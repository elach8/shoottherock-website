
import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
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

async function locateRim(apiKey: string, jpeg: Buffer): Promise<Rim> {
  // Normalize EXIF orientation so crop geometry and displayed image agree.
  const normalized = await sharp(jpeg).rotate().jpeg({ quality: 92 }).toBuffer();
  const metadata = await sharp(normalized).metadata();
  const imageW = metadata.width;
  const imageH = metadata.height;
  if (!imageW || !imageH) throw new Error("Missing image dimensions");

  const region = await askVision(
    apiKey,
    normalized,
    `You are a visual object locator. The camera is DIRECTLY BELOW an outdoor basketball hoop, pointing upward. Identify the LARGE FOREGROUND metal basketball rim (the rigid ring where the net attaches), NOT the small distant hoop, the backboard, the mounting bracket, or the bottom of the net. The metal ring can encircle net cords in this underside view. Return a loose RECTANGULAR region containing the entire metal ring with some context. Coordinates must be fractions of the FULL image, origin top-left. Return ONLY JSON {"found":true,"x":0.4,"y":0.2,"width":0.2,"height":0.2} or {"found":false}. Do not attempt precise circle measurement in this pass.`,
    "Find the large foreground METAL RIM and give a loose bounding rectangle around the entire ring, not around the net or backboard."
  );
  let box: Box = { found: false };
  if (region.found === true && unit(region.x) && unit(region.y) && unit(region.width) && unit(region.height) &&
      region.width > 0 && region.height > 0 && region.x + region.width <= 1.001 && region.y + region.height <= 1.001) {
    box = { found: true, x: region.x, y: region.y, width: region.width, height: region.height };
  }
  if (!box.found) return { found: false };

  // Expand the coarse region generously; a loose model box must not clip the metal ring.
  const centerX = (box.x + box.width / 2) * imageW;
  const centerY = (box.y + box.height / 2) * imageH;
  const side = Math.max(box.width * imageW, box.height * imageH) * 2.0;
  const left = Math.max(0, Math.floor(centerX - side / 2));
  const top = Math.max(0, Math.floor(centerY - side / 2));
  const right = Math.min(imageW, Math.ceil(centerX + side / 2));
  const bottom = Math.min(imageH, Math.ceil(centerY + side / 2));
  const cropW = right - left;
  const cropH = bottom - top;
  if (cropW < 20 || cropH < 20) return { found: false };

  const cropped = await sharp(normalized)
    .extract({ left, top, width: cropW, height: cropH })
    .resize({ width: 1024, height: 1024, fit: "inside", withoutEnlargement: false })
    .jpeg({ quality: 94 })
    .toBuffer();

  const precise = await askVision(
    apiKey,
    cropped,
    `You are measuring the physical METAL basketball rim in a CLOSE-UP image from a camera directly below the hoop. Find the rigid circular ring to which the net is attached. The ring can surround net cords; ignore the cords, backboard edge, bracket, and gathered bottom of the net. Estimate the center of the metal ring and its HORIZONTAL outer diameter. Return ONLY JSON {"found":true,"cx":0.5,"cy":0.5,"diameter":0.4} or {"found":false}. All coordinates are fractions of THIS CROPPED IMAGE (not the original), with top-left origin. cx and cy are the metal ring center, diameter is its leftmost-to-rightmost width divided by crop image width. If the metal rim cannot be identified, return found=false.`,
    "Look carefully at the metal ring itself. Return its center and horizontal diameter in normalized coordinates of THIS crop."
  );
  if (precise.found !== true || !unit(precise.cx) || !unit(precise.cy) || !unit(precise.diameter) || precise.diameter <= 0) {
    return { found: false };
  }
  // Cropping and resizing preserve normalized crop coordinates, so map back in original pixels.
  const cx = (left + precise.cx * cropW) / imageW;
  const cy = (top + precise.cy * cropH) / imageH;
  const diameter = (precise.diameter * cropW) / imageW;
  if (!unit(cx) || !unit(cy) || !unit(diameter) || diameter <= 0) return { found: false };
  return { found: true, cx, cy, diameter };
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

    const rim = await locateRim(apiKey, image);
    return NextResponse.json(rim, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Rim detection error:", error);
    return errorResponse("Unable to detect rim.", 500);
  }
}
