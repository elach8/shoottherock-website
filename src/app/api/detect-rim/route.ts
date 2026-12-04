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

type Candidate = { cx: number; cy: number; diameter: number };

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

// Draw nine labeled, enlarged views of the SAME region of the original image.
// Crop is chosen from the initial estimate and is identical for every candidate.
// The original-frame normalized coordinates are transformed into crop pixels.
function makeComparison(jpegBytes: Buffer, candidates: Candidate[], initial: Candidate): Buffer {
  const decoded = jpeg.decode(jpegBytes, {
    useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 20,
  });
  const { width: w, height: h, data } = decoded;
  const tileSize = 384;
  const outW = tileSize * 3;
  const outH = tileSize * 3;
  const out = Buffer.alloc(outW * outH * 4, 255);

  // Keep the entire rim and all nine possible circles visible, even if the
  // first-pass estimate is off. Square crop is defined in ORIGINAL pixels.
  const side = Math.min(w, h, Math.max(w * 0.46, initial.diameter * w * 2.8));
  const midX = initial.cx * w;
  const midY = initial.cy * h;
  const left = clamp(midX - side / 2, 0, w - side);
  const top = clamp(midY - side / 2, 0, h - side);
  const scale = tileSize / side;

  const glyphs: Record<string, string[]> = {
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

  for (let i = 0; i < 9; i++) {
    const ox = (i % 3) * tileSize;
    const oy = Math.floor(i / 3) * tileSize;
    const circle = candidates[i];
    const cx = (circle.cx * w - left) * scale;
    const cy = (circle.cy * h - top) * scale;
    const radius = circle.diameter * w * scale / 2;
    for (let y = 0; y < tileSize; y++) {
      const sy = clamp(Math.floor(top + (y + 0.5) / scale), 0, h - 1);
      for (let x = 0; x < tileSize; x++) {
        const sx = clamp(Math.floor(left + (x + 0.5) / scale), 0, w - 1);
        const src = (sy * w + sx) * 4;
        const dst = ((oy + y) * outW + ox + x) * 4;
        const distance = Math.hypot(x - cx, y - cy);
        const isRing = Math.abs(distance - radius) <= 2;
        const isCross = (Math.abs(x - cx) < 1 && Math.abs(y - cy) < 8) ||
          (Math.abs(y - cy) < 1 && Math.abs(x - cx) < 8);
        if (isRing || isCross) {
          out[dst] = 255; out[dst + 1] = 65; out[dst + 2] = 0;
        } else {
          out[dst] = data[src];
          out[dst + 1] = data[src + 1];
          out[dst + 2] = data[src + 2];
        }
        out[dst + 3] = 255;
      }
    }
    for (let y = 0; y < 46; y++) {
      for (let x = 0; x < 42; x++) {
        const dst = ((oy + y) * outW + ox + x) * 4;
        out[dst] = 0; out[dst + 1] = 0; out[dst + 2] = 0;
      }
    }
    const glyph = glyphs[String(i + 1)];
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 3; gx++) {
        if (glyph[gy][gx] !== "1") continue;
        for (let yy = 0; yy < 6; yy++) {
          for (let xx = 0; xx < 6; xx++) {
            const dst = ((oy + 7 + gy * 6 + yy) * outW + ox + 10 + gx * 6 + xx) * 4;
            out[dst] = 255; out[dst + 1] = 255; out[dst + 2] = 255;
          }
        }
      }
    }
  }
  console.log("Rim candidate crop:", { left, top, side, initial });
  return Buffer.from(jpeg.encode({ data: out, width: outW, height: outH }, 88).data);
}

type DetectionResult = { rim: Rim; comparisonImageBase64?: string };

async function locateRim(apiKey: string, image: Buffer): Promise<DetectionResult> {
  const initial = await askVision(
    apiKey,
    image,
    `You are examining a basketball hoop from DIRECTLY UNDERNEATH, looking upward. Identify the rigid METAL RING where the net attaches, not the net, backboard, or support. Give a rough circle centered on the metal rim. Coordinates are fractions of the full image; diameter is the horizontal metal-ring diameter divided by image width. Return ONLY JSON {"found":true,"cx":0.5,"cy":0.3,"diameter":0.2} or {"found":false}. These are approximate estimates, not precise measurements.`,
    "Estimate the center and horizontal diameter of the foreground METAL basketball rim."
  );
  if (initial.found !== true || !unit(initial.cx) || !unit(initial.cy) ||
      !unit(initial.diameter) || initial.diameter <= 0) return { rim: { found: false } };

  // Rows vary diameter; columns vary horizontal center.
  // A separate visual up/same/down choice refines vertical position.
  const candidates: Candidate[] = [];
  for (const dd of [-0.045, 0, 0.045]) {
    for (const dx of [-0.055, 0, 0.055]) {
      candidates.push({
        cx: clamp(initial.cx + dx, 0.01, 0.99),
        cy: initial.cy,
        diameter: clamp(initial.diameter + dd, 0.02, 0.95),
      });
    }
  }
  const sheet = makeComparison(image, candidates, { cx: initial.cx, cy: initial.cy, diameter: initial.diameter });
  const selection = await askVision(
    apiKey,
    sheet,
    `You are evaluating nine ENLARGED CLOSE-UPS of the SAME basketball-hoop photo, arranged in a 3x3 grid. Each tile shows exactly the same cropped region. Each tile has a unique number 1 through 9 and an ORANGE circle. The target is the rigid METAL RING where the net attaches, NOT the hanging net or backboard. Compare the ACTUAL DRAWN orange circles against the physical metal ring. The best circle should be centered on the rigid metal ring and its left and right edges should meet the metal ring, not the hanging net. Do not automatically prefer the middle option. Choose the ONE numbered tile whose orange circle best matches the metal ring's center and outer horizontal width. Also decide whether its center needs to move UP, DOWN, or STAY at the same vertical level to match the ring. Return ONLY JSON {"choice":5,"vertical":"same"}. choice must be an integer 1-9; vertical must be "up", "same", or "down". Do not output coordinates.`,
    "Look at the orange circles actually drawn in the nine ENLARGED numbered photos. Which one visually fits the metal basketball ring best? Is its center too high, too low, or correct vertically?"
  );
  const choice = selection.choice;
  const vertical = selection.vertical;
  if (!Number.isInteger(choice) || typeof choice !== "number" || choice < 1 || choice > 9 ||
      (vertical !== "up" && vertical !== "same" && vertical !== "down")) {
    console.error("Invalid visual selection", selection);
    return { rim: { found: false } };
  }
  const chosen = candidates[choice - 1];
  const cy = clamp(chosen.cy + (vertical === "up" ? -0.025 : vertical === "down" ? 0.025 : 0), 0, 1);
  console.log("Rim visual selection:", { initial, choice, vertical, final: { ...chosen, cy } });
  return {
    rim: { found: true, cx: chosen.cx, cy, diameter: chosen.diameter },
    comparisonImageBase64: sheet.toString("base64"),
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
