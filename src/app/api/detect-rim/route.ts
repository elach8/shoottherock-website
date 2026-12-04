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

// Show GPT only the original pixels of the hoop, enlarged, with NO grid,
// labels, circles, or example coordinates that could bias the answer.
function makeCloseup(image: Buffer, estimate: { cx: number; cy: number; diameter: number }):
  { jpegBytes: Buffer; crop: Crop } {
  const decoded = jpeg.decode(image, {
    useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 20,
  });
  const { width, height, data } = decoded;
  // Generous square crop: leave room for an imperfect first estimate.
  const side = Math.min(width, height, Math.max(width * 0.50, estimate.diameter * width * 3));
  const left = clamp(estimate.cx * width - side / 2, 0, width - side);
  const top = clamp(estimate.cy * height - side / 2, 0, height - side);
  const size = 900;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const sy = clamp(Math.floor(top + (y + 0.5) * side / size), 0, height - 1);
    for (let x = 0; x < size; x++) {
      const sx = clamp(Math.floor(left + (x + 0.5) * side / size), 0, width - 1);
      const source = (sy * width + sx) * 4;
      const dest = (y * size + x) * 4;
      out[dest] = data[source];
      out[dest + 1] = data[source + 1];
      out[dest + 2] = data[source + 2];
      out[dest + 3] = 255;
    }
  }
  return {
    jpegBytes: Buffer.from(jpeg.encode({ data: out, width: size, height: size }, 92).data),
    crop: { left, top, side, width, height },
  };
}

type Point = { x: number; y: number };
function point(value: unknown): value is Point {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return typeof p.x === "number" && Number.isFinite(p.x) && p.x >= 0 && p.x <= 1000 &&
    typeof p.y === "number" && Number.isFinite(p.y) && p.y >= 0 && p.y <= 1000;
}

async function locateRim(apiKey: string, image: Buffer): Promise<DetectionResult> {
  const initial = await askVision(
    apiKey,
    image,
    `Find the basketball hoop's rigid metal ring that holds the net, not the net itself. Return JSON with found (boolean) and, when found, cx, cy, diameter (numbers normalized 0 to 1 relative to the entire image). This is only a ROUGH crop locator. Do not use default or example values.`,
    "Locate the metal basketball rim so it can be cropped and enlarged."
  );
  if (initial.found !== true || !unit(initial.cx) || !unit(initial.cy) ||
      !unit(initial.diameter) || initial.diameter <= 0) {
    return { rim: { found: false } };
  }

  const { jpegBytes, crop } = makeCloseup(image, {
    cx: initial.cx, cy: initial.cy, diameter: initial.diameter,
  });
  const measured = await askVision(
    apiKey,
    jpegBytes,
    `This is one unmarked, enlarged 900 by 900 pixel photograph of a basketball hoop.
Identify the actual rigid METAL RING that supports the hanging net. Ignore the net strands, backboard, and support.
Report four distinct points on the visible METAL RING:
- left: the leftmost point on the metal ring's outer silhouette
- right: the rightmost point on the metal ring's outer silhouette
- top: the highest visible point on the metal ring's outline
- bottom: the lowest visible point on the metal ring's outline, NOT the bottom of the net
Each point has x and y, measured in the 900 by 900 image: x increases from left to right and y increases from top to bottom.
Return only JSON with keys found, left, right, top, bottom. Each point must be an object with numeric x and y. Do not copy example values or assume the rim is centered. If the metal ring cannot be distinguished, return found false.`,
    "Find four visible extremal points on the rigid metal hoop, not the net. Give their exact x,y pixel locations in this enlarged 900x900 photo."
  );
  // Permit a little out-of-bounds numerical noise, but never accept a
  // structurally invalid result as a plausible-looking circle.
  const valid = (v: unknown): v is { x: number; y: number } =>
    point(v) && v.x <= 900 && v.y <= 900;
  if (measured.found !== true || !valid(measured.left) || !valid(measured.right) ||
      !valid(measured.top) || !valid(measured.bottom)) {
    console.error("Rim point measurement invalid:", measured);
    return { rim: { found: false }, comparisonImageBase64: jpegBytes.toString("base64") };
  }
  const left = measured.left, right = measured.right;
  const top = measured.top, bottom = measured.bottom;
  const horizontalWidth = right.x - left.x;
  const verticalHeight = bottom.y - top.y;
  if (horizontalWidth < 20 || verticalHeight < 5 ||
      horizontalWidth > 650 || verticalHeight > horizontalWidth * 1.5 ||
      Math.abs(left.y - right.y) > horizontalWidth) {
    console.error("Rim point geometry implausible:", measured);
    return { rim: { found: false }, comparisonImageBase64: jpegBytes.toString("base64") };
  }

  const centerXInCrop = (left.x + right.x) / 2;
  const centerYInCrop = (top.y + bottom.y) / 2;
  const cx = (crop.left + centerXInCrop / 900 * crop.side) / crop.width;
  const cy = (crop.top + centerYInCrop / 900 * crop.side) / crop.height;
  const diameter = (horizontalWidth / 900 * crop.side) / crop.width;
  const rim: Rim = { found: true, cx, cy, diameter };
  console.log("Rim unmarked point measurement:", { initial, crop, points: measured, final: rim });
  return { rim, comparisonImageBase64: jpegBytes.toString("base64") };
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
