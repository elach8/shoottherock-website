
import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import jpeg from "jpeg-js";
import cbor from "cbor";

export const runtime = "nodejs";

const MODEL = "gpt-4o";
const MAX_IMAGE_BYTES = 1_500_000;
const TIMEOUT_MS = 45_000;

type Rim =
  | { found: true; cx: number; cy: number; diameter: number }
  | { found: false };

type Box =
  | { found: true; x: number; y: number; width: number; height: number }
  | { found: false };

function sha256(data: Buffer | string): Buffer {
  return createHash("sha256").update(data).digest();
}

function errorResponse(message: string, status: number) {
  return NextResponse.json(
    { error: message },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    }
  );
}

function decodeBase64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) {
    throw new Error("Invalid base64");
  }

  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Buffer.from(normalized, "base64");

  if (
    !bytes.length ||
    bytes.toString("base64").replace(/=+$/, "") !==
      normalized.replace(/=+$/, "")
  ) {
    throw new Error("Invalid base64 encoding");
  }

  return bytes;
}

function unit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

async function askVision(
  apiKey: string,
  image: Buffer,
  system: string,
  question: string
): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);

  let response: Response;

  try {
    response = await fetch(
      "https://api.openai.com/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: MODEL,
          temperature: 0,
          max_tokens: 250,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: system,
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: question,
                },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:image/jpeg;base64,${image.toString("base64")}`,
                    detail: "high",
                  },
                },
              ],
            },
          ],
        }),
        cache: "no-store",
        signal: controller.signal,
      }
    );
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    console.error(
      "Rim vision request failed:",
      response.status
    );
    throw new Error("Model request failed");
  }

  const result = await response.json();
  const content = result?.choices?.[0]?.message?.content;

  if (typeof content !== "string") {
    throw new Error("Invalid model response");
  }

  const parsed: unknown = JSON.parse(content);

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed)
  ) {
    throw new Error("Invalid model JSON");
  }

  return parsed as Record<string, unknown>;
}

// Crop and enlarge a JPEG using pure JavaScript.
// No Sharp, native libraries, or Linux binaries.
function cropAndEnlarge(
  source: Buffer,
  left: number,
  top: number,
  cropW: number,
  cropH: number
): Buffer {
  const decoded = jpeg.decode(source, {
    useTArray: true,
    maxMemoryUsageInMB: 256,
    maxResolutionInMP: 20,
  });

  const imageW = decoded.width;
  const imageH = decoded.height;

  if (
    left < 0 ||
    top < 0 ||
    cropW <= 0 ||
    cropH <= 0 ||
    left + cropW > imageW ||
    top + cropH > imageH
  ) {
    throw new Error("Invalid crop coordinates");
  }

  // Preserve aspect ratio while enlarging the region.
  const scale = 1024 / Math.max(cropW, cropH);

  const outputW = Math.max(1, Math.round(cropW * scale));
  const outputH = Math.max(1, Math.round(cropH * scale));

  const output = Buffer.alloc(outputW * outputH * 4);

  // Bilinear interpolation for smoother enlargement.
  for (let y = 0; y < outputH; y++) {
    const sy = Math.min(
      cropH - 1,
      Math.max(0, (y + 0.5) / scale - 0.5)
    );

    const y0 = Math.floor(sy);
    const y1 = Math.min(cropH - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < outputW; x++) {
      const sx = Math.min(
        cropW - 1,
        Math.max(0, (x + 0.5) / scale - 0.5)
      );

      const x0 = Math.floor(sx);
      const x1 = Math.min(cropW - 1, x0 + 1);
      const fx = sx - x0;

      const a = ((top + y0) * imageW + left + x0) * 4;
      const b = ((top + y0) * imageW + left + x1) * 4;
      const c = ((top + y1) * imageW + left + x0) * 4;
      const d = ((top + y1) * imageW + left + x1) * 4;

      const dst = (y * outputW + x) * 4;

      for (let channel = 0; channel < 3; channel++) {
        const upper =
          decoded.data[a + channel] * (1 - fx) +
          decoded.data[b + channel] * fx;

        const lower =
          decoded.data[c + channel] * (1 - fx) +
          decoded.data[d + channel] * fx;

        output[dst + channel] = Math.round(
          upper * (1 - fy) + lower * fy
        );
      }

      output[dst + 3] = 255;
    }
  }

  const encoded = jpeg.encode(
    {
      data: output,
      width: outputW,
      height: outputH,
    },
    90
  );

  return Buffer.from(encoded.data);
}

async function locateRim(
  apiKey: string,
  image: Buffer
): Promise<Rim> {
  // Decode once to obtain original dimensions.
  const decoded = jpeg.decode(image, {
    useTArray: true,
    maxMemoryUsageInMB: 256,
    maxResolutionInMP: 20,
  });

  const imageW = decoded.width;
  const imageH = decoded.height;

  if (!imageW || !imageH) {
    throw new Error("Missing image dimensions");
  }

  // PASS 1: Locate the approximate metal rim.
  const region = await askVision(
    apiKey,
    image,
    `You are a visual object locator.

The camera is DIRECTLY BELOW a basketball hoop,
pointing upward.

Identify the LARGE FOREGROUND METAL basketball rim.

The rim is the rigid circular metal ring where
the net attaches.

Do NOT identify:
- The hanging net
- The bottom opening of the net
- The backboard
- The mounting bracket
- A small distant basketball hoop

Find a loose rectangular region containing
the entire metal ring with some context.

Coordinates are normalized fractions of the
FULL image, origin at the top-left.

Return ONLY JSON:

{"found":true,"x":0.4,"y":0.2,"width":0.2,"height":0.2}

Or:

{"found":false}

Do not attempt precise circle measurement
in this first pass.`,
    "Locate the large foreground metal basketball rim. Return a loose rectangle around the entire metal ring, not the hanging net."
  );

  let box: Box = { found: false };

  if (
    region.found === true &&
    unit(region.x) &&
    unit(region.y) &&
    unit(region.width) &&
    unit(region.height) &&
    region.width > 0 &&
    region.height > 0 &&
    region.x + region.width <= 1.001 &&
    region.y + region.height <= 1.001
  ) {
    box = {
      found: true,
      x: region.x,
      y: region.y,
      width: region.width,
      height: region.height,
    };
  }

  if (!box.found) {
    return { found: false };
  }

  // Expand the approximate region generously.
  const centerX = (box.x + box.width / 2) * imageW;
  const centerY = (box.y + box.height / 2) * imageH;

  const side =
    Math.max(
      box.width * imageW,
      box.height * imageH
    ) * 2.0;

  const left = Math.max(
    0,
    Math.floor(centerX - side / 2)
  );

  const top = Math.max(
    0,
    Math.floor(centerY - side / 2)
  );

  const right = Math.min(
    imageW,
    Math.ceil(centerX + side / 2)
  );

  const bottom = Math.min(
    imageH,
    Math.ceil(centerY + side / 2)
  );

  const cropW = right - left;
  const cropH = bottom - top;

  if (cropW < 20 || cropH < 20) {
    return { found: false };
  }

  // Crop and enlarge using jpeg-js.
  const cropped = cropAndEnlarge(
    image,
    left,
    top,
    cropW,
    cropH
  );

  // PASS 2: Precisely locate the metal ring.
  const precise = await askVision(
    apiKey,
    cropped,
    `You are measuring the physical METAL basketball
rim in a close-up image.

The camera is directly below the hoop.

Find the rigid metal circular ring where
the basketball net attaches.

IMPORTANT:
- Locate the METAL RING itself.
- Do not center on the hanging net.
- Do not measure the bottom of the net.
- Ignore the backboard and support bracket.
- The metal ring may appear elliptical due
  to perspective.

Estimate:
1. The center of the metal ring.
2. Its horizontal outer diameter.

All coordinates must be normalized fractions
of THIS CROPPED IMAGE, not the original image.

cx = horizontal center divided by crop width.
cy = vertical center divided by crop height.
diameter = horizontal outer diameter divided
by crop width.

Return ONLY JSON:

{"found":true,"cx":0.5,"cy":0.5,"diameter":0.4}

Or:

{"found":false}

If the metal rim cannot be identified,
return found=false.`,
    "Measure the center and horizontal outer diameter of the METAL basketball rim in this enlarged crop. Ignore the net."
  );

  if (
    precise.found !== true ||
    !unit(precise.cx) ||
    !unit(precise.cy) ||
    !unit(precise.diameter) ||
    precise.diameter <= 0
  ) {
    return { found: false };
  }

  // Convert crop coordinates back to full-frame coordinates.
  const cx =
    (left + precise.cx * cropW) / imageW;

  const cy =
    (top + precise.cy * cropH) / imageH;

  const diameter =
    (precise.diameter * cropW) / imageW;

  if (
    !unit(cx) ||
    !unit(cy) ||
    !unit(diameter) ||
    diameter <= 0
  ) {
    return { found: false };
  }

  console.log("Rim detection:", {
    pass1: box,
    crop: { left, top, cropW, cropH },
    pass2: precise,
    final: { cx, cy, diameter },
  });

  return {
    found: true,
    cx,
    cy,
    diameter,
  };
}

export async function POST(request: NextRequest) {
  try {
    const apiKey = process.env.OPENAI_API_KEY;
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SECRET_KEY;
    const teamId = process.env.APPLE_TEAM_ID;
    const bundleId = process.env.APPLE_BUNDLE_ID;

    if (
      !apiKey ||
      !supabaseUrl ||
      !supabaseKey ||
      !teamId ||
      !bundleId
    ) {
      return errorResponse(
        "Rim detection unavailable.",
        503
      );
    }

    if (
      Number(request.headers.get("content-length") || 0) >
      2_200_000
    ) {
      return errorResponse("Request too large.", 413);
    }

    let input: Record<string, unknown>;

    try {
      const body: unknown = await request.json();

      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body)
      ) {
        throw new Error();
      }

      input = body as Record<string, unknown>;
    } catch {
      return errorResponse("Invalid JSON request.", 400);
    }

    const {
      imageBase64,
      keyId,
      challenge,
      assertion,
    } = input;

    if (
      typeof imageBase64 !== "string" ||
      typeof keyId !== "string" ||
      typeof challenge !== "string" ||
      typeof assertion !== "string" ||
      keyId.length > 256 ||
      challenge.length > 256 ||
      assertion.length > 8192 ||
      imageBase64.length > 2_100_000
    ) {
      return errorResponse(
        "Invalid detection request.",
        400
      );
    }

    let image: Buffer;
    let challengeBytes: Buffer;
    let authData: Buffer;
    let signature: Buffer;

    try {
      image = decodeBase64(imageBase64);
      challengeBytes = decodeBase64(challenge);

      const parsed = cbor.decodeFirstSync(
        decodeBase64(assertion)
      );

      if (
        !parsed ||
        !Buffer.isBuffer(parsed.authenticatorData) ||
        !Buffer.isBuffer(parsed.signature)
      ) {
        throw new Error();
      }

      authData = parsed.authenticatorData;
      signature = parsed.signature;
    } catch {
      return errorResponse(
        "Invalid image or authentication encoding.",
        400
      );
    }

    if (
      image.length > MAX_IMAGE_BYTES ||
      image.length < 100 ||
      challengeBytes.length !== 32
    ) {
      return errorResponse(
        "Invalid image or challenge size.",
        400
      );
    }

    if (
      image[0] !== 0xff ||
      image[1] !== 0xd8 ||
      image[image.length - 2] !== 0xff ||
      image[image.length - 1] !== 0xd9
    ) {
      return errorResponse(
        "Expected a JPEG image.",
        400
      );
    }

    if (
      authData.length < 37 ||
      !authData
        .subarray(0, 32)
        .equals(sha256(`${teamId}.${bundleId}`))
    ) {
      return errorResponse("Invalid app identity.", 403);
    }

    const counter = authData.readUInt32BE(33);

    const supabase = createClient(
      supabaseUrl,
      supabaseKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );

    const {
      data: installation,
      error: lookupError,
    } = await supabase
      .from("ai_app_installations")
      .select("id, public_key, sign_count, is_active")
      .eq("key_id", keyId)
      .maybeSingle();

    if (lookupError) {
      return errorResponse(
        "Authentication unavailable.",
        503
      );
    }

    if (!installation?.is_active) {
      return errorResponse(
        "Unregistered device.",
        403
      );
    }

    if (
      counter <= Number(installation.sign_count)
    ) {
      return errorResponse(
        "Assertion replay detected.",
        403
      );
    }

    // Preserve v1 signing contract.
    const imageBindingHash = sha256(
      Buffer.concat([
        Buffer.from("detect-rim:v1:", "utf8"),
        image,
      ])
    );

    const clientDataHash = sha256(
      Buffer.concat([
        challengeBytes,
        imageBindingHash,
      ])
    );

    const nonce = sha256(
      Buffer.concat([
        authData,
        clientDataHash,
      ])
    );

    let valid = false;

    try {
      valid = verify(
        "sha256",
        nonce,
        createPublicKey(installation.public_key),
        signature
      );
    } catch {
      return errorResponse(
        "Invalid assertion signature.",
        403
      );
    }

    if (!valid) {
      return errorResponse(
        "Invalid assertion signature.",
        403
      );
    }

    const {
      data: consumed,
      error: consumeError,
    } = await supabase.rpc(
      "consume_ai_assertion",
      {
        p_key_id: keyId,
        p_challenge_hash: sha256(challenge).toString("hex"),
        p_new_sign_count: counter,
      }
    );

    if (consumeError) {
      return errorResponse(
        "Authentication unavailable.",
        503
      );
    }

    if (consumed !== true) {
      return errorResponse(
        "Challenge expired or already used.",
        403
      );
    }

    const rim = await locateRim(apiKey, image);

    return NextResponse.json(rim, {
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("Rim detection error:", error);

    return errorResponse(
      "Unable to detect rim.",
      500
    );
  }
}
