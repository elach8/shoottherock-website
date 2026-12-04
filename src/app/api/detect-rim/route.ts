import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import jpeg from "jpeg-js";
import cbor from "cbor";

export const runtime = "nodejs";

const MODEL = "gpt-4o";
const MAX_IMAGE_BYTES = 1_500_000;
const TIMEOUT_MS = 45_000;

type Rim = { found: true; cx: number; cy: number; diameter: number } | { found: false };
type Box = { found: true; x: number; y: number; width: number; height: number } | { found: false };

function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}
function errorResponse(message: string, status: number) {
  return NextResponse.json({ error: message }, { status, headers: { "Cache-Control": "no-store" } });
}
function decodeBase64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) throw new Error("Invalid base64");
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Buffer.from(normalized, "base64");
  if (!bytes.length || bytes.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) {
    throw new Error("Invalid base64 encoding");
  }
  return bytes;
}
function unit(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

async function askVision(apiKey: string, jpeg: Buffer, system: string, question: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: 250,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: [
            { type: "text", text: question },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}`, detail: "high" } },
          ] },
        ],
      }),
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    console.error("Rim vision request failed:", response.status);
    throw new Error("Model request failed");
  }
  const result = await response.json();
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Invalid model response");
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid model JSON");
  return parsed as Record<string, unknown>;
}

type DetectionResult = { rim: Rim; comparisonImageBase64?: string };
type Crop = { left: number; top: number; side: number; width: number; height: number };

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

// Make ONE large, unmarked close-up with a coordinate grid. The coordinates
// describe positions within this crop, not positions within the original frame.
// Grid numbers 0-100 increase left-to-right and top-to-bottom.
function makeGridImage(image: Buffer, estimate: { cx: number; cy: number; diameter: number }):
  { jpegBytes: Buffer; crop: Crop } {
  const decoded = jpeg.decode(image, {
    useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 20,
  });
  const { width, height, data } = decoded;
  const side = Math.min(width, height, Math.max(width * 0.43, estimate.diameter * width * 2.5));
  const left = clamp(estimate.cx * width - side / 2, 0, width - side);
  const top = clamp(estimate.cy * height - side / 2, 0, height - side);
  const pictureSize = 720;
  const margin = 40;
  const outSize = pictureSize + margin;
  const out = Buffer.alloc(outSize * outSize * 4, 255);

  function pixel(x: number, y: number, r: number, g: number, b: number): void {
    if (x < 0 || x >= outSize || y < 0 || y >= outSize) return;
    const i = (y * outSize + x) * 4;
    out[i] = r; out[i + 1] = g; out[i + 2] = b; out[i + 3] = 255;
  }
  const glyphs: Record<string, string[]> = {
    "0": ["111", "101", "101", "101", "111"],
    "1": ["010", "110", "010", "010", "111"],
    "2": ["111", "001", "111", "100", "111"],
    "3": ["111", "001", "111", "001", "111"],
    "4": ["101", "101", "111", "001", "001"],
    "5": ["111", "100", "111", "001", "111"],
    "6": ["111", "100", "111", "101", "111"],
    "7": ["111", "001", "001", "001", "001"],
    "8": ["111", "101", "111", "101", "111"],
    "9": ["111", "101", "111", "001", "111"],
  };
  function number(value: number, x: number, y: number): void {
    const text = String(value);
    const scale = 2;
    for (let k = 0; k < text.length; k++) {
      const glyph = glyphs[text[k]];
      for (let gy = 0; gy < 5; gy++) for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] !== "1") continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          pixel(x + k * 8 + gx * scale + dx, y + gy * scale + dy, 0, 0, 0);
        }
      }
    }
  }

  // Enlarged crop: copy the actual source pixels, not a generated picture.
  for (let y = 0; y < pictureSize; y++) {
    const sy = clamp(Math.floor(top + (y + 0.5) * side / pictureSize), 0, height - 1);
    for (let x = 0; x < pictureSize; x++) {
      const sx = clamp(Math.floor(left + (x + 0.5) * side / pictureSize), 0, width - 1);
      const si = (sy * width + sx) * 4;
      pixel(x + margin, y + margin, data[si], data[si + 1], data[si + 2]);
    }
  }

  // Thin, low-opacity lines so metal rim edges remain visible. Numbered every
  // 10 units; GPT can interpolate to single units between grid lines.
  for (let step = 0; step <= 10; step++) {
    const at = margin + Math.round(step * pictureSize / 10);
    const v = step * 10;
    number(v, Math.max(1, at - (v === 100 ? 11 : v >= 10 ? 7 : 3)), 10);
    number(v, 5, Math.min(outSize - 12, at - 5));
    for (let p = margin; p < outSize; p++) {
      for (const [x, y] of [[at, p], [p, at]]) {
        if (x >= outSize || y >= outSize) continue;
        const i = (y * outSize + x) * 4;
        // Mix 25% cyan into original pixels, rather than obscuring the rim.
        out[i] = Math.round(out[i] * 0.75);
        out[i + 1] = Math.round(out[i + 1] * 0.75 + 170 * 0.25);
        out[i + 2] = Math.round(out[i + 2] * 0.75 + 255 * 0.25);
      }
    }
  }
  return {
    jpegBytes: Buffer.from(jpeg.encode({ data: out, width: outSize, height: outSize }, 90).data),
    crop: { left, top, side, width, height },
  };
}

async function locateRim(apiKey: string, image: Buffer): Promise<DetectionResult> {
  const initial = await askVision(
    apiKey,
    image,
    `Locate the basketball hoop's rigid metal rim (the ring to which the net is attached), not the hanging net. Give only a rough position and horizontal size, normalized to the entire image. Return JSON {"found":true,"cx":0.5,"cy":0.3,"diameter":0.2} or {"found":false}. The numeric values shown are FORMAT EXAMPLES, not answers.`,
    "Where is the rigid metal basketball rim? Give a rough center and horizontal diameter."
  );
  if (initial.found !== true || !unit(initial.cx) || !unit(initial.cy) ||
      !unit(initial.diameter) || initial.diameter <= 0) {
    return { rim: { found: false } };
  }

  const { jpegBytes, crop } = makeGridImage(image, {
    cx: initial.cx, cy: initial.cy, diameter: initial.diameter,
  });
  const edges = await askVision(
    apiKey,
    jpegBytes,
    `You are looking at ONE enlarged real photograph of a basketball hoop, overlaid with a cyan coordinate grid. Grid coordinates run from 0 to 100 horizontally (LEFT to RIGHT) and 0 to 100 vertically (TOP to BOTTOM), with 10-unit grid lines. The labels along the top give X; labels along the left give Y. Locate the RIGID METAL RIM to which the net attaches, NOT the hanging net, backboard, or a shadow. Identify four extrema of the METAL RIM: leftmost metal-ring point X, rightmost metal-ring point X, topmost metal-ring point Y, and bottommost metal-ring point Y. Estimate positions between the grid lines as precisely as possible. The metal rim is a ring seen in perspective, so its visible outline may be elliptical. Do not include the hanging net in its vertical extent. Return ONLY JSON {"found":true,"left":25,"right":55,"top":25,"bottom":40} or {"found":false}. These numbers are FORMAT EXAMPLES, not answers.`,
    "Read the four outermost metal RIM edges against the coordinate grid. What are left, right, top, and bottom on the 0–100 grid? Ignore the net."
  );
  const valid = (v: unknown): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
  if (edges.found !== true || !valid(edges.left) || !valid(edges.right) ||
      !valid(edges.top) || !valid(edges.bottom) ||
      edges.right <= edges.left || edges.bottom <= edges.top) {
    console.error("Invalid rim grid edges:", edges);
    return { rim: { found: false }, comparisonImageBase64: jpegBytes.toString("base64") };
  }

  const leftPx = crop.left + edges.left / 100 * crop.side;
  const rightPx = crop.left + edges.right / 100 * crop.side;
  const topPx = crop.top + edges.top / 100 * crop.side;
  const bottomPx = crop.top + edges.bottom / 100 * crop.side;
  const cx = (leftPx + rightPx) / 2 / crop.width;
  const cy = (topPx + bottomPx) / 2 / crop.height;
  const diameter = (rightPx - leftPx) / crop.width;
  console.log("Rim grid measurement:", { initial, crop, edges, final: { cx, cy, diameter } });
  return {
    rim: { found: true, cx, cy, diameter },
    comparisonImageBase64: jpegBytes.toString("base64"),
  };
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.OPENAI_API_KEY;
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SECRET_KEY;
    const teamId = process.env.APPLE_TEAM_ID;
    const bundleId = process.env.APPLE_BUNDLE_ID;
    if (!apiKey || !supabaseUrl || !supabaseKey || !teamId || !bundleId) {
      return errorResponse("Rim detection unavailable.", 503);
    }
    if (Number(request.headers.get("content-length") || 0) > 2_200_000) {
      return errorResponse("Request too large.", 413);
    }
    let input: Record<string, unknown>;
    try {
      const body: unknown = await request.json();
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
      input = body as Record<string, unknown>;
    } catch { return errorResponse("Invalid JSON request.", 400); }
    const { imageBase64, keyId, challenge, assertion } = input;
    if (typeof imageBase64 !== "string" || typeof keyId !== "string" ||
        typeof challenge !== "string" || typeof assertion !== "string" ||
        keyId.length > 256 || challenge.length > 256 || assertion.length > 8192 || imageBase64.length > 2_100_000) {
      return errorResponse("Invalid detection request.", 400);
    }
    let image: Buffer, challengeBytes: Buffer, authData: Buffer, signature: Buffer;
    try {
      image = decodeBase64(imageBase64);
      challengeBytes = decodeBase64(challenge);
      const parsed = cbor.decodeFirstSync(decodeBase64(assertion));
      if (!parsed || !Buffer.isBuffer(parsed.authenticatorData) || !Buffer.isBuffer(parsed.signature)) throw new Error();
      authData = parsed.authenticatorData;
      signature = parsed.signature;
    } catch { return errorResponse("Invalid image or authentication encoding.", 400); }
    if (image.length > MAX_IMAGE_BYTES || image.length < 100 || challengeBytes.length !== 32) {
      return errorResponse("Invalid image or challenge size.", 400);
    }
    if (image[0] !== 0xff || image[1] !== 0xd8 || image[image.length - 2] !== 0xff || image[image.length - 1] !== 0xd9) {
      return errorResponse("Expected a JPEG image.", 400);
    }
    if (authData.length < 37 || !authData.subarray(0, 32).equals(sha256(`${teamId}.${bundleId}`))) {
      return errorResponse("Invalid app identity.", 403);
    }
    const counter = authData.readUInt32BE(33);
    const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: installation, error: lookupError } = await supabase.from("ai_app_installations")
      .select("id, public_key, sign_count, is_active").eq("key_id", keyId).maybeSingle();
    if (lookupError) return errorResponse("Authentication unavailable.", 503);
    if (!installation?.is_active) return errorResponse("Unregistered device.", 403);
    if (counter <= Number(installation.sign_count)) return errorResponse("Assertion replay detected.", 403);
    // Preserve v1 signing contract; existing Swift client requires no changes.
    const imageBindingHash = sha256(Buffer.concat([Buffer.from("detect-rim:v1:", "utf8"), image]));
    const clientDataHash = sha256(Buffer.concat([challengeBytes, imageBindingHash]));
    const nonce = sha256(Buffer.concat([authData, clientDataHash]));
    let valid = false;
    try { valid = verify("sha256", nonce, createPublicKey(installation.public_key), signature); }
    catch { return errorResponse("Invalid assertion signature.", 403); }
    if (!valid) return errorResponse("Invalid assertion signature.", 403);
    const { data: consumed, error: consumeError } = await supabase.rpc("consume_ai_assertion", {
      p_key_id: keyId, p_challenge_hash: sha256(challenge).toString("hex"), p_new_sign_count: counter,
    });
    if (consumeError) return errorResponse("Authentication unavailable.", 503);
    if (consumed !== true) return errorResponse("Challenge expired or already used.", 403);

    const detection = await locateRim(apiKey, image);
    return NextResponse.json(
      { ...detection.rim, comparisonImageBase64: detection.comparisonImageBase64 },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Rim detection error:", error);
    return errorResponse("Unable to detect rim.", 500);
  }
}
