import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import cbor from "cbor";

export const runtime = "nodejs";

const MODEL = "gpt-4o-mini";
const MAX_IMAGE_BYTES = 1_500_000;
const INSTRUCTIONS = `You are locating the rigid METAL basketball hoop RING, NOT the hanging net. The rim is the solid oval/ellipse at the TOP of the net, directly beneath and in front of the backboard. In an upward-looking camera view the rim can be nearly edge-on. NEVER mark the narrow bottom opening of the net, its dangling cords, or the empty space below the net. Return JSON only: {"found":true,"cx":0.5,"cy":0.3,"diameter":0.15} or {"found":false}. cx and cy are the center of the METAL RING normalized to the supplied image width and height. diameter is the visible HORIZONTAL width of the metal ring divided by image width. If the metal ring is not identifiable, found=false. Do not guess a net position.`;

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
  if (!bytes.length || bytes.toString("base64").replace(/=+$/, "") !== normalized.replace(/=+$/, "")) throw new Error("Invalid base64 encoding");
  return bytes;
}
type Rim = { found: true; cx: number; cy: number; diameter: number } | { found: false };
async function locateRim(apiKey: string, jpeg: Buffer, instruction: string): Promise<Rim> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL, temperature: 0, max_tokens: 200,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: INSTRUCTIONS },
          { role: "user", content: [
            { type: "text", text: instruction },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}`, detail: "high" } },
          ] },
        ],
      }), cache: "no-store", signal: controller.signal,
    });
  } finally { clearTimeout(timeout); }
  if (!response.ok) {
    console.error("Rim detection model failed:", response.status);
    throw new Error("Model request failed");
  }
  const result = await response.json();
  const content = result?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Invalid model response");
  const parsed: unknown = JSON.parse(content);
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid coordinates");
  const p = parsed as Record<string, unknown>;
  if (p.found !== true) return { found: false };
  const { cx, cy, diameter } = p;
  if (typeof cx !== "number" || typeof cy !== "number" || typeof diameter !== "number" ||
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(diameter) ||
      cx < 0 || cx > 1 || cy < 0 || cy > 1 || diameter <= 0 || diameter > 1) {
    throw new Error("Invalid coordinates");
  }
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

    // Pass 1: find an approximate metal rim location in the full frame.
    const coarse = await locateRim(apiKey, image,
      "Find the metal RING at the TOP of the net, not the bottom of the net. Give an approximate center and horizontal width.");
    if (!coarse.found) return NextResponse.json({ found: false }, { headers: { "Cache-Control": "no-store" } });

    // Pass 2: crop around the candidate, biased upward to include the actual rim even if
    // the first pass mistakenly centered on the hanging net. The crop is enlarged for vision.
    const metadata = await sharp(image).metadata();
    const width = metadata.width || 0, height = metadata.height || 0;
    if (width < 100 || height < 100) return errorResponse("Invalid image dimensions.", 400);
    const candidateX = coarse.cx * width;
    const candidateY = coarse.cy * height;
    const ringWidth = Math.max(30, coarse.diameter * width);
    const cropWidth = Math.min(width, Math.max(ringWidth * 4, width * 0.38));
    const cropHeight = Math.min(height, Math.max(ringWidth * 5, height * 0.35));
    const left = Math.max(0, Math.min(width - cropWidth, candidateX - cropWidth / 2));
    const top = Math.max(0, Math.min(height - cropHeight, candidateY - cropHeight * 0.68));
    const region = { left: Math.floor(left), top: Math.floor(top),
      width: Math.min(width - Math.floor(left), Math.max(1, Math.floor(cropWidth))),
      height: Math.min(height - Math.floor(top), Math.max(1, Math.floor(cropHeight))) };
    const cropped = await sharp(image).extract(region).resize({ width: 1200, withoutEnlargement: false }).jpeg({ quality: 88 }).toBuffer();
    const refined = await locateRim(apiKey, cropped,
      "This is a magnified crop near a basketball hoop. Identify ONLY the rigid metal rim where the net is attached. The bottom of the net is NOT the rim. Return coordinates relative to THIS CROP.");
    if (!refined.found) return NextResponse.json({ found: false }, { headers: { "Cache-Control": "no-store" } });

    const cx = (region.left + refined.cx * region.width) / width;
    const cy = (region.top + refined.cy * region.height) / height;
    const diameter = (refined.diameter * region.width) / width;
    return NextResponse.json({ found: true, cx, cy, diameter }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Rim detection error:", error);
    return errorResponse("Unable to detect rim.", 500);
  }
}
