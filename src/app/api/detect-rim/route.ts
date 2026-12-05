import { NextRequest, NextResponse } from "next/server";
import { createHash, createPublicKey, verify } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import jpeg from "jpeg-js";
import cbor from "cbor";
import cvModule from "@techstark/opencv-js";

export const runtime = "nodejs";
export const maxDuration = 300; // Image editing can take substantially longer than vision calls.

const MAX_IMAGE_BYTES = 1_500_000;

type Rim = { found: true; cx: number; cy: number; diameter: number; ellipseWidth: number; ellipseHeight: number; ellipseAngle: number } | { found: false };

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
  form.append("prompt", "This is a real photograph of a basketball hoop viewed from below. Draw one thin, vivid pure neon-green (#00FF00) CLOSED outline directly along the visible rigid METAL basketball rim where the net attaches. Do not outline the hanging net or backboard. Preserve the original scene, perspective and object locations as closely as possible. No other green marks, text, or shapes.");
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

// Fit a near-circular ellipse to mapped green pixels, including partial arcs.
// All optimization coordinates are isotropic (original image pixels / span).
function fitRimEllipse(green: {x:number;y:number}[]) {
  const quant = (v:number[], p:number) => v.sort((a,b)=>a-b)[Math.floor((v.length-1)*p)];
  const left=quant(green.map(p=>p.x),.02), right=quant(green.map(p=>p.x),.98);
  const top=quant(green.map(p=>p.y),.02), bottom=quant(green.map(p=>p.y),.98);
  const span=right-left, ox=(left+right)/2, oy=(top+bottom)/2;
  if (!(span>0)) throw new Error('Invalid rim span');
  // Spatial bins prevent thick strokes and densely sampled sections dominating.
  const bins=new Map<string,{x:number;y:number;n:number}>();
  for(const p of green){
    const x=(p.x-ox)/span,y=(p.y-oy)/span;
    if(Math.abs(x)>1 || Math.abs(y)>1.5) continue;
    const k=`${Math.floor(x*100)},${Math.floor(y*100)}`;
    const b=bins.get(k) ?? {x:0,y:0,n:0}; b.x+=x;b.y+=y;b.n++;bins.set(k,b);
  }
  const pts=Array.from(bins.values(),b=>({x:b.x/b.n,y:b.y/b.n}));
  if(pts.length<20) throw new Error('Too few rim samples');
  // Parameters: center x/y, major radius, minor/major ratio, rotation radians.
  const lo=[-.45,-.65,.40,.75,-Math.PI/2], hi=[.45,.85,1.1,1,Math.PI/2];
  const clamp=(v:number,i:number)=>Math.max(lo[i],Math.min(hi[i],v));
  function loss(v:number[]){
    const [x,y,a,r,t]=v,b=a*r,c=Math.cos(t),s=Math.sin(t);let sum=0;
    for(const p of pts){
      const dx=p.x-x,dy=p.y-y,u=c*dx+s*dy,w=-s*dx+c*dy;
      const f=(u/a)**2+(w/b)**2-1;
      const d=Math.abs(f)/Math.max(.1,2*Math.hypot(u/(a*a),w/(b*b)));
      sum+=d<.025?d*d: .05*d-.000625;
    }
    return sum/pts.length;
  }
  let best:number[]=[] , score=Infinity;
  for(const y of [0,.18,.35,-.18]) for(const t of [0,Math.PI/4,-Math.PI/4,Math.PI/2]){
    let v=[0,y,.52,.85,t], f=loss(v), steps=[.05,.05,.05,.05,.2];
    for(let iter=0;iter<220;iter++){
      let improved=false;
      for(let j=0;j<5;j++) for(const sign of [-1,1]){
        const q=v.slice();q[j]=clamp(q[j]+sign*steps[j],j);const g=loss(q);
        if(g<f-1e-12){v=q;f=g;improved=true;}
      }
      if(!improved){steps=steps.map(s=>s*.65);if(steps[0]<.00015)break;}
    }
    if(f<score){best=v;score=f;}
  }
  const [x,y,a,r,t]=best;
  if(!Number.isFinite(score)||score>.003) throw new Error('Unreliable ellipse fit');
  // Require substantial angular coverage, not a closed outline.
  const angles=pts.map(p=>{const dx=p.x-x,dy=p.y-y,c=Math.cos(t),s=Math.sin(t);return Math.atan2((-s*dx+c*dy)/(a*r),(c*dx+s*dy)/a);}).sort((a,b)=>a-b);
  let gap=angles[0]+2*Math.PI-angles[angles.length-1];
  for(let i=1;i<angles.length;i++)gap=Math.max(gap,angles[i]-angles[i-1]);
  if(2*Math.PI-gap<Math.PI*.65) throw new Error('Rim arc too short to fit reliably');
  return {x:ox+x*span,y:oy+y*span,width:2*a*span,height:2*a*r*span,angle:t*180/Math.PI};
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
    const fit = fitRimEllipse(green);
    if (fit.width < src.width*0.025 || fit.width > src.width*0.45 ||
        fit.x < 0 || fit.x > src.width || fit.y < 0 || fit.y > src.height)
      throw new Error("Implausible fitted rim geometry");
    const rim: Rim = { found: true, cx: fit.x/src.width, cy: fit.y/src.height,
      diameter: fit.width/src.width, ellipseWidth: fit.width/src.width,
      ellipseHeight: fit.height/src.width, ellipseAngle: fit.angle };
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
