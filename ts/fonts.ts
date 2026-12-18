import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { Cutfile } from "./store.ts";
import type { Asset, MetaObject } from "./types.ts";

export type FontFormat = "woff2" | "ttf" | "otf";

export interface EmbedFontOptions {
  id: string;
  family: string;
  weight?: string | number;
  style?: string;
  path?: string;
  bytes?: Uint8Array;
  format?: FontFormat;
}

export interface EmbeddedFont {
  id: string;
  family: string;
  weight: string | number;
  style: string;
  format: FontFormat;
  mime: string;
  blob_sha256: string | null;
  byte_length: number | null;
  uri: string | null;
  meta: MetaObject;
}

const FONT_MIME_BY_FORMAT: Record<FontFormat, string> = {
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

const CSS_FORMAT_BY_FORMAT: Record<FontFormat, string> = {
  woff2: "woff2",
  ttf: "truetype",
  otf: "opentype",
};

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  return JSON.parse(raw) as T;
}

function inferFormatFromExtension(filePath?: string | null): FontFormat | null {
  if (!filePath) return null;
  const ext = extname(filePath).toLowerCase();
  if (ext === ".woff2") return "woff2";
  if (ext === ".ttf") return "ttf";
  if (ext === ".otf") return "otf";
  return null;
}

function inferFormatFromBytes(bytes: Uint8Array): FontFormat | null {
  if (bytes.byteLength < 4) return null;
  // "wOF2"
  if (bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32) {
    return "woff2";
  }
  // "OTTO" (CFF OpenType)
  if (bytes[0] === 0x4f && bytes[1] === 0x54 && bytes[2] === 0x54 && bytes[3] === 0x4f) {
    return "otf";
  }
  // TrueType sfnt (\x00\x01\x00\x00) or Apple "true"
  if (
    (bytes[0] === 0x00 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x00) ||
    (bytes[0] === 0x74 && bytes[1] === 0x72 && bytes[2] === 0x75 && bytes[3] === 0x65)
  ) {
    return "ttf";
  }
  return null;
}

function inferFormatFromMime(mime?: string | null): FontFormat | null {
  if (!mime) return null;
  const normalized = mime.toLowerCase().trim();
  if (normalized === "font/woff2" || normalized === "application/font-woff2") return "woff2";
  if (normalized === "font/otf" || normalized === "application/font-sfnt-otf" || normalized === "application/vnd.ms-opentype") {
    return "otf";
  }
  if (normalized === "font/ttf" || normalized === "application/x-font-ttf" || normalized === "application/x-font-truetype") {
    return "ttf";
  }
  return null;
}

function isFontFormat(value: unknown): value is FontFormat {
  return value === "woff2" || value === "ttf" || value === "otf";
}

function escapeCssString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\d ")
    .replace(/\n/g, "\\a ");
}

/**
 * Embed a binary font (.woff2, .ttf, or .otf) inside the `.cut` `blobs` table
 * and register it as a `kind = 'font'` asset with typography metadata.
 */
export function embedFont(file: Cutfile, opts: EmbedFontOptions): EmbeddedFont {
  if (!opts.id || opts.id.trim().length === 0) {
    throw new Error("embedFont requires a non-empty font asset id");
  }
  if (!opts.family || opts.family.trim().length === 0) {
    throw new Error(`embedFont('${opts.id}') requires a non-empty font family`);
  }

  let fontBytes: Uint8Array;
  if (opts.bytes !== undefined) {
    fontBytes = opts.bytes;
  } else if (opts.path !== undefined) {
    fontBytes = readFileSync(opts.path);
  } else {
    throw new Error(`embedFont('${opts.id}') requires either 'bytes' or 'path'`);
  }

  if (fontBytes.byteLength === 0) {
    throw new Error(`embedFont('${opts.id}') received empty font binary data`);
  }

  const format: FontFormat =
    opts.format ??
    inferFormatFromExtension(opts.path) ??
    inferFormatFromBytes(fontBytes) ??
    "ttf";

  if (!isFontFormat(format)) {
    throw new Error(`Unsupported font format '${String(format)}' for font '${opts.id}'`);
  }

  const mime = FONT_MIME_BY_FORMAT[format];
  const weight: string | number = opts.weight ?? 400;
  const style = opts.style ?? "normal";

  const blobSha256 = file.putBlob(fontBytes, mime);
  const meta: MetaObject = {
    family: opts.family,
    weight,
    style,
    format,
  };

  const asset: Asset = {
    id: opts.id,
    kind: "font",
    uri: opts.path ?? null,
    blob_sha256: blobSha256,
    sha256: blobSha256,
    meta,
  };
  file.putAsset(asset);

  return {
    id: opts.id,
    family: opts.family,
    weight,
    style,
    format,
    mime,
    blob_sha256: blobSha256,
    byte_length: fontBytes.byteLength,
    uri: opts.path ?? null,
    meta,
  };
}

/**
 * List all `kind = 'font'` assets registered in the `.cut` file.
 */
export function listEmbeddedFonts(file: Cutfile): EmbeddedFont[] {
  const rows = file.db
    .prepare(
      `
      SELECT
        a.id,
        a.uri,
        a.blob_sha256,
        a.meta,
        b.mime AS blob_mime,
        b.byte_length AS blob_byte_length
      FROM assets a
      LEFT JOIN blobs b ON b.sha256 = a.blob_sha256
      WHERE a.kind = 'font'
      ORDER BY a.id ASC
    `
    )
    .all() as Record<string, unknown>[];

  return rows.map((row) => {
    const id = String(row.id);
    const uri = (row.uri as string | null) ?? null;
    const blobSha256 = (row.blob_sha256 as string | null) ?? null;
    const blobMime = (row.blob_mime as string | null) ?? null;
    const byteLength = row.blob_byte_length != null ? Number(row.blob_byte_length) : null;
    const meta = parseJson<MetaObject>(row.meta, {});

    const format: FontFormat = isFontFormat(meta.format)
      ? meta.format
      : inferFormatFromMime(blobMime) ?? inferFormatFromExtension(uri) ?? "ttf";

    const family = typeof meta.family === "string" && meta.family.length > 0 ? meta.family : id;
    const weight =
      typeof meta.weight === "number" || typeof meta.weight === "string" ? meta.weight : 400;
    const style = typeof meta.style === "string" && meta.style.length > 0 ? meta.style : "normal";
    const mime = blobMime ?? FONT_MIME_BY_FORMAT[format];

    return {
      id,
      family,
      weight,
      style,
      format,
      mime,
      blob_sha256: blobSha256,
      byte_length: byteLength,
      uri,
      meta,
    };
  });
}

/**
 * Generate ready-to-inject `@font-face` CSS rules with inline base64 data URIs
 * for every embedded font stored inside the `.cut` file.
 */
export function generateFontFaceCSS(file: Cutfile): string {
  const fonts = listEmbeddedFonts(file);
  const rules: string[] = [];

  for (const font of fonts) {
    if (!font.blob_sha256) continue;
    const blob = file.getBlob(font.blob_sha256);
    if (!blob) continue;

    const base64 = Buffer.from(
      blob.data.buffer,
      blob.data.byteOffset,
      blob.data.byteLength
    ).toString("base64");

    const mime = blob.mime || FONT_MIME_BY_FORMAT[font.format];
    const cssFormat = CSS_FORMAT_BY_FORMAT[font.format];
    const family = escapeCssString(font.family);
    const style = String(font.style).trim() || "normal";
    const weight = String(font.weight).trim() || "400";

    rules.push(
      [
        "@font-face {",
        `  font-family: "${family}";`,
        `  font-style: ${style};`,
        `  font-weight: ${weight};`,
        `  font-display: block;`,
        `  src: url(data:${mime};base64,${base64}) format("${cssFormat}");`,
        "}",
      ].join("\n")
    );
  }

  return rules.join("\n\n");
}

/**
 * Cleanly inject `<style data-cutfile-fonts>...</style>` into an HTML document's `<head>`,
 * replacing any previously injected Cutfile font block, or prepending if no `<head>` exists.
 */
export function injectFontCSSIntoHTML(html: string, css: string): string {
  if (!css || css.trim().length === 0) {
    return html;
  }

  const safeCss = css.replace(/<\/style/gi, "<\\/style");
  const styleTag = `<style data-cutfile-fonts>\n${safeCss}\n</style>`;

  const existingTagRe = /<style\b[^>]*\bdata-cutfile-fonts\b[^>]*>[\s\S]*?<\/style>/i;
  if (existingTagRe.test(html)) {
    return html.replace(existingTagRe, () => styleTag);
  }

  const headOpenRe = /<head(\s[^>]*)?>/i;
  if (headOpenRe.test(html)) {
    return html.replace(headOpenRe, (match) => `${match}\n${styleTag}`);
  }

  const headCloseRe = /<\/head>/i;
  if (headCloseRe.test(html)) {
    return html.replace(headCloseRe, (match) => `${styleTag}\n${match}`);
  }

  return `${styleTag}\n${html}`;
}
