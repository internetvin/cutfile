import { readFileSync } from "node:fs";
import type { Cutfile } from "./store.ts";
import type { Asset, MetaObject } from "./types.ts";

export const CUBE_LUT_MIME = "text/plain; charset=utf-8";

export interface EmbedLutOptions {
  id: string;
  name: string;
  cubeText?: string;
  path?: string;
  meta?: Record<string, unknown>;
}

export interface EmbeddedLut {
  id: string;
  name: string;
  title: string;
  size: number;
  mime: string;
  blob_sha256: string;
  byte_length: number;
  uri: string | null;
  meta: MetaObject;
}

export interface ParsedCubeLut {
  title: string;
  size: number;
  data: Float32Array;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function validateCubeSize(size: number): number {
  if (!Number.isInteger(size) || size < 2 || size > 256) {
    throw new Error(`Invalid 3D LUT size '${size}': expected an integer between 2 and 256`);
  }
  return size;
}

/**
 * Parse a standard Adobe/Iridas 3D `.cube` LUT file (R-fastest order).
 * Supports `TITLE`, `LUT_3D_SIZE`, `DOMAIN_MIN`, `DOMAIN_MAX`, comments (`#`), and blank lines.
 */
export function parseCubeLut(cubeText: string): ParsedCubeLut {
  const lines = cubeText.split(/\r?\n/);
  let title = "";
  let size: number | null = null;
  let data: Float32Array | null = null;
  let writeIdx = 0;

  for (let lineNum = 0; lineNum < lines.length; lineNum++) {
    let line = lines[lineNum].trim();
    if (line.length === 0 || line.startsWith("#")) continue;

    // Strip inline comments
    const commentIdx = line.indexOf("#");
    if (commentIdx !== -1) {
      line = line.slice(0, commentIdx).trim();
      if (line.length === 0) continue;
    }

    if (line.startsWith("TITLE")) {
      const rest = line.slice(5).trim();
      if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
        title = rest.slice(1, -1);
      } else {
        title = rest;
      }
      continue;
    }

    if (line.startsWith("LUT_1D_SIZE")) {
      throw new Error(`Line ${lineNum + 1}: 1D .cube LUTs (LUT_1D_SIZE) are not supported; expected LUT_3D_SIZE`);
    }

    if (line.startsWith("LUT_3D_SIZE")) {
      const parts = line.split(/\s+/);
      if (parts.length < 2) {
        throw new Error(`Line ${lineNum + 1}: missing LUT_3D_SIZE value`);
      }
      const parsedSize = Number(parts[1]);
      size = validateCubeSize(parsedSize);
      data = new Float32Array(size * size * size * 3);
      continue;
    }

    if (line.startsWith("DOMAIN_MIN") || line.startsWith("DOMAIN_MAX")) {
      const parts = line.split(/\s+/);
      if (parts.length !== 4 || parts.slice(1).some((v) => !Number.isFinite(Number(v)))) {
        throw new Error(`Line ${lineNum + 1}: invalid ${parts[0]} directive '${line}'`);
      }
      continue;
    }

    // Data triplet: r g b
    const parts = line.split(/\s+/);
    if (parts.length !== 3) {
      throw new Error(`Line ${lineNum + 1}: expected 3 floats (R G B), got '${line}'`);
    }
    if (size === null || data === null) {
      throw new Error(`Line ${lineNum + 1}: encountered LUT data before LUT_3D_SIZE header`);
    }

    const r = Number(parts[0]);
    const g = Number(parts[1]);
    const b = Number(parts[2]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
      throw new Error(`Line ${lineNum + 1}: non-finite LUT value in '${line}'`);
    }

    if (writeIdx + 3 > data.length) {
      throw new Error(
        `Line ${lineNum + 1}: too many LUT entries for LUT_3D_SIZE ${size} (expected ${size * size * size} triplets)`
      );
    }

    data[writeIdx++] = r;
    data[writeIdx++] = g;
    data[writeIdx++] = b;
  }

  if (size === null || data === null) {
    throw new Error("Invalid .cube LUT: missing LUT_3D_SIZE header");
  }

  const expectedFloats = size * size * size * 3;
  if (writeIdx !== expectedFloats) {
    throw new Error(
      `Invalid .cube LUT: expected ${size * size * size} RGB triplets (${expectedFloats} floats), found ${writeIdx / 3}`
    );
  }

  return { title, size, data };
}

/**
 * Embed a `.cube` 3D LUT inside the `.cut` `blobs` table (`text/plain; charset=utf-8`)
 * and register it as a `kind = 'lut'` asset.
 */
export function embedLut(file: Cutfile, opts: EmbedLutOptions): EmbeddedLut {
  if (!opts.id || opts.id.trim().length === 0) {
    throw new Error("embedLut requires a non-empty LUT asset id");
  }
  if (!opts.name || opts.name.trim().length === 0) {
    throw new Error(`embedLut('${opts.id}') requires a non-empty LUT name`);
  }

  let cubeText: string;
  if (opts.cubeText !== undefined) {
    cubeText = opts.cubeText;
  } else if (opts.path !== undefined) {
    cubeText = readFileSync(opts.path, "utf8");
  } else {
    throw new Error(`embedLut('${opts.id}') requires either 'cubeText' or 'path'`);
  }

  if (cubeText.trim().length === 0) {
    throw new Error(`embedLut('${opts.id}') received empty .cube text`);
  }

  const parsed = parseCubeLut(cubeText);
  const bytes = Buffer.from(cubeText, "utf8");
  const blobSha256 = file.putBlob(bytes, CUBE_LUT_MIME);

  const meta: MetaObject = {
    ...(opts.meta ?? {}),
    name: opts.name,
    title: parsed.title || opts.name,
    lut_3d_size: parsed.size,
    format: "cube",
  };

  const asset: Asset = {
    id: opts.id,
    kind: "lut",
    uri: opts.path ?? null,
    blob_sha256: blobSha256,
    sha256: blobSha256,
    meta,
  };
  file.putAsset(asset);

  return {
    id: opts.id,
    name: opts.name,
    title: parsed.title || opts.name,
    size: parsed.size,
    mime: CUBE_LUT_MIME,
    blob_sha256: blobSha256,
    byte_length: bytes.byteLength,
    uri: opts.path ?? null,
    meta,
  };
}

/**
 * Build a `.cube` string by evaluating a `(r, g, b) => [rOut, gOut, bOut]` transform
 * across an `N x N x N` lattice in standard R-fastest order (`b` outer, `g` middle, `r` inner).
 */
function buildCube(
  title: string,
  size: number,
  transform: (r: number, g: number, b: number) => [number, number, number]
): string {
  const n = validateCubeSize(size);
  const inv = 1 / (n - 1);
  const lines: string[] = [
    `TITLE "${title.replace(/"/g, "'")}"`,
    `LUT_3D_SIZE ${n}`,
    "DOMAIN_MIN 0.0 0.0 0.0",
    "DOMAIN_MAX 1.0 1.0 1.0",
  ];

  for (let bi = 0; bi < n; bi++) {
    const b = bi * inv;
    for (let gi = 0; gi < n; gi++) {
      const g = gi * inv;
      for (let ri = 0; ri < n; ri++) {
        const r = ri * inv;
        const [ro, go, bo] = transform(r, g, b);
        lines.push(
          `${clamp(ro, 0, 1).toFixed(6)} ${clamp(go, 0, 1).toFixed(6)} ${clamp(bo, 0, 1).toFixed(6)}`
        );
      }
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Exact Sony S-Log3 EOTF (normalized 10-bit code value in [0, 1] -> scene-referred linear reflection).
 * 18% middle grey maps from 420/1023 -> 0.18; black (0% reflection) maps from 95/1023 -> 0.0.
 */
function slog3ToLinear(x: number): number {
  const x10 = x * 1023.0;
  if (x10 >= 171.2102946929) {
    return Math.pow(10, (x10 - 420.0) / 261.5) * (0.18 + 0.01) - 0.01;
  }
  return ((x10 - 95.0) * 0.01125) / (171.2102946929 - 95.0);
}

/**
 * Exact Sony S-Gamut3.Cine (D65) -> Linear Rec.709 / BT.709 (D65) 3x3 color matrix.
 * Row sums equal 1.000000 to preserve D65 neutral white balance.
 */
function sGamut3CineToRec709(r: number, g: number, b: number): [number, number, number] {
  const r709 = 1.6269474099 * r - 0.5401385388 * g - 0.0868088711 * b;
  const g709 = -0.1785155272 * r + 1.4179409274 * g - 0.2394254002 * b;
  const b709 = -0.0444361150 * r - 0.1959199662 * g + 1.2403560812 * b;
  return [r709, g709, b709];
}

/**
 * C1-continuous rational highlight shoulder roll-off.
 * Leaves values <= knee untouched (preserving 18% middle grey) and smoothly compresses
 * scene-linear highlights asymptotically toward 1.0.
 */
function applyShoulderRollOff(v: number, knee: number): number {
  if (v <= 0) return 0;
  if (v <= knee) return v;
  const d = v - knee;
  const m = 1 - knee;
  return knee + (m * d) / (m + d);
}

/**
 * Standard ITU-R BT.709 OETF (linear [0, 1] -> display-referred Rec.709 [0, 1]).
 */
function linearToBt709(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  if (v < 0.018) return 4.5 * v;
  return clamp(1.099 * Math.pow(v, 0.45) - 0.099, 0, 1);
}

/**
 * Generate an identity 3D `.cube` LUT for testing and passthrough verification.
 */
export function generateIdentityCube(size = 17): string {
  return buildCube("Cutfile Identity", size, (r, g, b) => [r, g, b]);
}

/**
 * Generate a clean, accurate Sony S-Log3 / S-Gamut3.Cine -> Rec.709 3D `.cube` LUT
 * using the exact Sony S-Log3 EOTF, S-Gamut3.Cine-to-BT.709 matrix, smooth highlight
 * shoulder roll-off, and BT.709 OETF.
 */
export function generateSlog3Rec709Cube(size = 17): string {
  return buildCube("Sony S-Log3 S-Gamut3.Cine to Rec.709", size, (r, g, b) => {
    const lr = slog3ToLinear(r);
    const lg = slog3ToLinear(g);
    const lb = slog3ToLinear(b);

    let [r709, g709, b709] = sGamut3CineToRec709(lr, lg, lb);

    // Clamp negative out-of-gamut excursions smoothly to 0
    r709 = Math.max(0, r709);
    g709 = Math.max(0, g709);
    b709 = Math.max(0, b709);

    // Smooth highlight shoulder roll-off with gentle specular desaturation
    const luma = 0.2126 * r709 + 0.7152 * g709 + 0.0722 * b709;
    const knee = 0.45;
    let sr = applyShoulderRollOff(r709, knee);
    let sg = applyShoulderRollOff(g709, knee);
    let sb = applyShoulderRollOff(b709, knee);
    const sLuma = applyShoulderRollOff(luma, knee);

    if (luma > 0.8) {
      const desat = clamp((luma - 0.8) / 6.0, 0, 0.45);
      sr = sr * (1 - desat) + sLuma * desat;
      sg = sg * (1 - desat) + sLuma * desat;
      sb = sb * (1 - desat) + sLuma * desat;
    }

    return [linearToBt709(sr), linearToBt709(sg), linearToBt709(sb)];
  });
}

/**
 * Generate a moody nocturnal cinema 3D `.cube` LUT from Sony S-Log3 / S-Gamut3.Cine:
 * deep rich shadows, subtle teal-cool shadow toe, warm clean skin tones, and filmic
 * highlight roll-off (tailored for night scenes and car interiors).
 */
export function generateNocturnalFilmCube(size = 17): string {
  return buildCube("Cutfile Nocturnal Film (S-Log3)", size, (r, g, b) => {
    const lr = slog3ToLinear(r);
    const lg = slog3ToLinear(g);
    const lb = slog3ToLinear(b);

    let [r709, g709, b709] = sGamut3CineToRec709(lr, lg, lb);

    r709 = Math.max(0, r709);
    g709 = Math.max(0, g709);
    b709 = Math.max(0, b709);

    // Filmic contrast pivoted cleanly around 18% middle grey for deep nocturnal shadows
    const pivot = 0.18;
    const contrastPower = 1.14;
    const shapeLinear = (v: number): number => {
      if (v <= 0) return 0;
      return pivot * Math.pow(v / pivot, contrastPower);
    };

    r709 = shapeLinear(r709);
    g709 = shapeLinear(g709);
    b709 = shapeLinear(b709);

    // Filmic highlight shoulder roll-off with natural specular desaturation
    const lumaLin = 0.2126 * r709 + 0.7152 * g709 + 0.0722 * b709;
    const knee = 0.4;
    let sr = applyShoulderRollOff(r709, knee);
    let sg = applyShoulderRollOff(g709, knee);
    let sb = applyShoulderRollOff(b709, knee);
    const sLuma = applyShoulderRollOff(lumaLin, knee);

    if (lumaLin > 0.65) {
      const desat = clamp((lumaLin - 0.65) / 5.0, 0, 0.55);
      sr = sr * (1 - desat) + sLuma * desat;
      sg = sg * (1 - desat) + sLuma * desat;
      sb = sb * (1 - desat) + sLuma * desat;
    }

    // Encode to display-referred Rec.709
    let dr = linearToBt709(sr);
    let dg = linearToBt709(sg);
    let db = linearToBt709(sb);

    // Subtle filmic split-tone & skin-tone preservation in display space
    const y = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;

    // 1. Subtle teal-cool shadow toe (fades smoothly to 0 at pure black and above 0.45 luma)
    const shadowWeight = Math.pow(clamp(1 - y / 0.45, 0, 1), 2.0);
    const blackProtect = clamp(y * 8.0, 0, 1);
    const toeAmt = shadowWeight * blackProtect;
    dr -= 0.022 * toeAmt;
    dg += 0.006 * toeAmt;
    db += 0.028 * toeAmt;

    // 2. Warm clean skin tones in mid-high range (protecting warm hues from cool cast)
    const midWeight = Math.exp(-Math.pow((y - 0.52) / 0.24, 2));
    const warmMask = clamp((dr - db) * 2.5, 0, 1);
    const skinWeight = midWeight * (0.35 + 0.65 * warmMask);
    dr += 0.018 * skinWeight;
    dg += 0.006 * skinWeight;
    db -= 0.014 * skinWeight;

    // 3. Saturation discipline: clean blacks, rich midtones, gentle highlight roll-off
    const yPost = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
    const satGain = 0.88 + 0.16 * Math.sin(clamp(yPost, 0, 1) * Math.PI);
    dr = yPost + (dr - yPost) * satGain;
    dg = yPost + (dg - yPost) * satGain;
    db = yPost + (db - yPost) * satGain;

    return [clamp(dr, 0, 1), clamp(dg, 0, 1), clamp(db, 0, 1)];
  });
}
