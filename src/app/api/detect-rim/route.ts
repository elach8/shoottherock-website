import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import jpeg from "jpeg-js";
import cbor from "cbor";
import cvModule from "@techstark/opencv-js";

export const runtime = "nodejs";
export const maxDuration = 300; // Image editing can take substantially longer than vision calls.

const MAX_IMAGE_BYTES = 1_500_000;

type Rim =
  | { found: true; cx: number; cy: number; diameter: number;
      ellipseWidth: number; ellipseHeight: number; ellipseAngle: number }
  | { found: false };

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
type DetectionResult = { rim: Rim; comparisonImageBase64?: string };
// Image editing and feature alignment require @techstark/opencv-js.
// Return no detection rather than silently trusting an unaligned generated image.
async function editRim(apiKey: string, input: Buffer): Promise<Buffer> {
  const form = new FormData();
  form.append("model", "gpt-image-2");
  form.append("image", new Blob([new Uint8Array(input)], { type: "image/jpeg" }), "hoop.jpg");
  form.append("prompt", "This is a real photograph of a basketball hoop viewed from below. Trace the ENTIRE basketball metal rim with exactly ONE thin, vivid pure neon-green (#00FF00) CLOSED ELLIPSE, following the metal ring where the net attaches. IMPORTANT: mark the FRONT (lower in the image) half AND the BACK (upper in the image) half of the ring, making one continuous 360-degree loop. Do NOT mark only the upper/back semicircle. If net strands obscure part of the metal, continue the green line through that small occlusion to complete the loop. Follow the actual perspective and apparent elliptical shape; do not make it a circle. Do not outline the hanging net, backboard, or support. Preserve the original scene, perspective, and object locations as closely as possible. No other green marks, text, or shapes.");
  form.append("size", "1024x1536");
  form.append("quality", "medium");
  form.append("output_format", "jpeg");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 115000);
  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST", headers: { Authorization: `Bearer ${apiKey}` },
      body: form, cache: "no-store", signal: controller.signal,
    });
  } finally { clearTimeout(timer); }
  if (!response.ok) {
    console.error("Rim image edit error", response.status, (await response.text()).slice(0, 400));
    throw new Error("Image edit failed");
  }
  const json = await response.json();
  const b64 = json?.data?.[0]?.b64_json;
  if (typeof b64 !== "string") throw new Error("Image edit returned no image");
  return Buffer.from(b64, "base64");
}

// OpenCV 5 exposes a Promise until its WebAssembly runtime is ready.
// Older releases expose a module initialized by onRuntimeInitialized.
// Cache the readiness check across requests in the same Vercel worker.
let openCvReady: Promise<any> | undefined;
function getOpenCv(): Promise<any> {
  if (!openCvReady) {
    openCvReady = (async () => {
      const module: any = cvModule;
      if (module instanceof Promise) {
        const ready: any = await module;
        if (!ready?.Mat) throw new Error("OpenCV promise resolved without Mat");
        return ready;
      }
      if (module?.Mat) return module;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("OpenCV runtime initialization timed out")), 20000);
        module.onRuntimeInitialized = () => {
          clearTimeout(timeout);
          resolve();
        };
        if (module.Mat) {
          clearTimeout(timeout);
          resolve();
        }
      });
      if (!module.Mat) throw new Error("OpenCV runtime initialized without Mat");
      return module;
    })().catch((error) => {
      openCvReady = undefined;
      throw error;
    });
  }
  return openCvReady;
}

// OpenCV ORB features match unchanged details in the original and generated image.
// RANSAC estimates the transformation; reject low-confidence registrations.
async function alignAndMeasure(original: Buffer, edited: Buffer): Promise<{
  rim: Rim; comparisonImageBase64: string;
}> {
  const cv = await getOpenCv();
  const src = jpeg.decode(original, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 20 });
  const dst = jpeg.decode(edited, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 20 });
  const resources: any[] = [];
  const keep = <T>(obj: T): T => { resources.push(obj); return obj; };
  try {
    const toMat = (im: typeof src) => {
      const mat = keep(new cv.Mat(im.height, im.width, cv.CV_8UC4));
      mat.data.set(im.data);
      return mat;
    };
    const a = toMat(src), b = toMat(dst);
    const grayA = keep(new cv.Mat()), grayB = keep(new cv.Mat());
    cv.cvtColor(a, grayA, cv.COLOR_RGBA2GRAY);
    cv.cvtColor(b, grayB, cv.COLOR_RGBA2GRAY);
    const orb = keep(new cv.ORB(1600));
    const kpa = keep(new cv.KeyPointVector()), kpb = keep(new cv.KeyPointVector());
    const da = keep(new cv.Mat()), db = keep(new cv.Mat());
    const emptyMask = keep(new cv.Mat());
    orb.detectAndCompute(grayA, emptyMask, kpa, da);
    orb.detectAndCompute(grayB, emptyMask, kpb, db);
    if (da.rows < 30 || db.rows < 30) throw new Error("Too few image features");
    const matcher = keep(new cv.BFMatcher(cv.NORM_HAMMING, false));
    const matches = keep(new cv.DMatchVectorVector());
    matcher.knnMatch(db, da, matches, 2);
    const pairs: { sx: number; sy: number; dx: number; dy: number }[] = [];
    for (let i = 0; i < matches.size(); i++) {
      const group = matches.get(i);
      try {
        if (group.size() < 2) continue;
        const m = group.get(0), n = group.get(1);
        if (m.distance >= 0.72 * n.distance) continue;
        const p = kpb.get(m.queryIdx).pt;
        const q = kpa.get(m.trainIdx).pt;
        pairs.push({ sx: p.x, sy: p.y, dx: q.x, dy: q.y });
      } finally { group.delete(); }
    }
    if (pairs.length < 20) throw new Error(`Insufficient matched features: ${pairs.length}`);
    const from = keep(cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(p => [p.sx, p.sy])));
    const to = keep(cv.matFromArray(pairs.length, 1, cv.CV_32FC2, pairs.flatMap(p => [p.dx, p.dy])));
    const inliers = keep(new cv.Mat());
    const H = keep(cv.findHomography(from, to, cv.RANSAC, 3.5, inliers));
    if (H.rows !== 3 || H.cols !== 3) throw new Error("Alignment failed");
    let count = 0, errorSum = 0;
    const h = H.data64F.length ? H.data64F : H.data32F;
    const project = (x: number, y: number) => {
      const w = h[6] * x + h[7] * y + h[8];
      return { x: (h[0] * x + h[1] * y + h[2]) / w,
        y: (h[3] * x + h[4] * y + h[5]) / w };
    };
    for (let i = 0; i < pairs.length; i++) {
      if (inliers.data[i] !== 1) continue;
      count++;
      const q = project(pairs[i].sx, pairs[i].sy);
      errorSum += Math.hypot(q.x - pairs[i].dx, q.y - pairs[i].dy);
    }
    const meanError = errorSum / Math.max(1, count);
    if (count < 18 || count / pairs.length < 0.28 || meanError > 3.5)
      throw new Error(`Unreliable alignment: ${count}/${pairs.length}, ${meanError.toFixed(2)} px`);

    // Green mask from GENERATED pixels. Coordinates are transferred with the
    // measured homography, never with model-supplied numbers.
    const green: { x: number; y: number }[] = [];
    for (let y = 0; y < dst.height; y++) for (let x = 0; x < dst.width; x++) {
      const i = (y * dst.width + x) * 4;
      const r = dst.data[i], g = dst.data[i + 1], bl = dst.data[i + 2];
      if (g > 115 && g > r * 1.6 && g > bl * 1.35 && g - Math.max(r, bl) > 65) {
        const q = project(x, y);
        if (Number.isFinite(q.x) && Number.isFinite(q.y) && q.x >= 0 && q.y >= 0 && q.x < src.width && q.y < src.height)
          green.push(q);
      }
    }
    if (green.length < 70) throw new Error("No usable green rim outline");
    // Fit an ellipse to the green marking in ORIGINAL-image coordinates.
    // OpenCV fitEllipse needs at least five 2D points and returns a rotated
    // rectangle whose width/height are the ellipse's full axis lengths.
    // Sample pixels to keep the WASM allocation bounded.
    const step = Math.max(1, Math.ceil(green.length / 4000));
    const samples = green.filter((_, i) => i % step === 0);
    if (samples.length < 20) throw new Error("Not enough green pixels for ellipse fit");
    const points = keep(cv.matFromArray(samples.length, 1, cv.CV_32FC2,
      samples.flatMap(p => [p.x, p.y])));
    const fitted = cv.fitEllipse(points);
    const centerX = Number(fitted.center.x), centerY = Number(fitted.center.y);
    const axisA = Number(fitted.size.width), axisB = Number(fitted.size.height);
    const angle = Number(fitted.angle);
    if (![centerX, centerY, axisA, axisB, angle].every(Number.isFinite))
      throw new Error("Invalid fitted ellipse");
    const major = Math.max(axisA, axisB);
    const minor = Math.min(axisA, axisB);
    if (major < src.width * 0.025 || major > src.width * 0.45 ||
        minor < major * 0.12 || minor > major * 1.02 ||
        centerX < 0 || centerX >= src.width || centerY < 0 || centerY >= src.height)
      throw new Error("Implausible fitted rim ellipse");

    // Fitting a conic to just the BACK semicircle can return a convincing but
    // completely wrong, shallow ellipse. A good residual alone cannot catch it.
    // Verify that green pixels cover most of the circumference, including the
    // FRONT half. Count occupied angular sectors in ellipse-local coordinates.
    const radians = angle * Math.PI / 180;
    const cos = Math.cos(radians), sin = Math.sin(radians);
    const SECTORS = 36;
    const occupied = new Array<number>(SECTORS).fill(0);
    let near = 0;
    let front = 0, back = 0;
    for (const p of samples) {
      const dx = p.x - centerX, dy = p.y - centerY;
      const u = (dx * cos + dy * sin) / (axisA / 2);
      const v = (-dx * sin + dy * cos) / (axisB / 2);
      const radial = Math.hypot(u, v);
      if (Math.abs(radial - 1) >= 0.16) continue;
      near++;
      const theta = (Math.atan2(v, u) + Math.PI * 2) % (Math.PI * 2);
      const sector = Math.min(SECTORS - 1, Math.floor(theta / (2 * Math.PI) * SECTORS));
      occupied[sector]++;
      if (dy >= 0) front++; else back++;
    }
    const coverage = occupied.filter(n => n >= 2).length;
    let longestGap = 0, gap = 0;
    for (let i = 0; i < SECTORS * 2; i++) {
      if (occupied[i % SECTORS] < 2) {
        gap++;
        longestGap = Math.max(longestGap, gap);
      } else gap = 0;
    }
    longestGap = Math.min(longestGap, SECTORS);
    console.log("Rim ellipse quality:", {
      near, samples: samples.length, coverage, sectors: SECTORS,
      longestGap, front, back, axisA, axisB, angle,
    });
    // 27/36 sectors = 270 degrees; maximum unmarked contiguous arc = 80 degrees.
    // Also reject markings confined to one side of the fitted center.
    if (near / samples.length < 0.65 || coverage < 27 || longestGap > 8 ||
        front < 0.15 * near || back < 0.15 * near) {
      throw new Error(`Incomplete rim outline: ${coverage}/${SECTORS} sectors, ` +
        `gap=${longestGap}, front=${front}, back=${back}, near=${near}/${samples.length}`);
    }

    // Backward compatibility: existing Swift expects cx, cy and diameter.
    // The new ellipse dimensions are normalized to ORIGINAL frame width;
    // angle is degrees clockwise in image coordinates.
    const rim: Rim = {
      found: true,
      cx: centerX / src.width,
      cy: centerY / src.height,
      diameter: major / src.width,
      ellipseWidth: axisA / src.width,
      ellipseHeight: axisB / src.width,
      ellipseAngle: angle,
    };
    console.log("Rim image-edit alignment:", { matches:pairs.length, inliers:count, meanError, final:rim });
    // Existing Swift diagnostic shows the generated marked image.
    return { rim, comparisonImageBase64: edited.toString("base64") };
  } finally {
    for (const item of resources.reverse()) { try { item.delete?.(); } catch {} }
  }
}

async function locateRim(apiKey: string, image: Buffer): Promise<DetectionResult> {
  const edited = await editRim(apiKey, image);
  try { return await alignAndMeasure(image, edited); }
  catch (error) {
    console.error("Rim alignment rejected:", error);
    return { rim: { found: false }, comparisonImageBase64: edited.toString("base64") };
  }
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
