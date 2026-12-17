// Turns a stored file into something an AI agent can read: text, or an image.
import { Env } from "./env";
import { FileMeta, extOf } from "./data";

export type Extracted =
  | { kind: "text"; format: string; text: string; info?: Record<string, unknown> }
  | { kind: "image"; mimeType: string; data: string; info?: Record<string, unknown> }
  | { kind: "unsupported"; reason: string };

const TEXT_EXTS = new Set(["txt", "log", "md", "markdown", "csv", "tsv", "json", "xml", "html", "htm", "ics", "yaml", "yml", "rtf", "svg"]);
const SHEET_EXTS = new Set(["xlsx", "xls", "xlsm", "ods"]);
const AGENT_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BYTES = 3_500_000;

export function classify(file: Pick<FileMeta, "filename" | "content_type">): string {
  const ct = (file.content_type || "").toLowerCase();
  const ext = extOf(file.filename);
  if (ct === "application/pdf" || ext === "pdf") return "pdf";
  if (ct.startsWith("image/")) return "image";
  if (SHEET_EXTS.has(ext) || ct.includes("spreadsheetml") || ct === "application/vnd.ms-excel" || ct.includes("opendocument.spreadsheet"))
    return "spreadsheet";
  if (ext === "docx" || ct.includes("wordprocessingml")) return "docx";
  if (ct.startsWith("text/") || ct === "application/json" || ct === "application/xml" || TEXT_EXTS.has(ext)) return "text";
  if (ct.startsWith("audio/")) return "audio";
  if (ct.startsWith("video/")) return "video";
  return "other";
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Parses "1-3,5" into page numbers. */
export function parsePages(spec: string | undefined, max = 10000): number[] | undefined {
  if (!spec) return undefined;
  const out: number[] = [];
  for (const part of spec.split(",")) {
    const m = part.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let i = Math.min(a, b); i <= Math.max(a, b) && out.length < max; i++) if (i >= 1) out.push(i);
  }
  return out.length ? out : undefined;
}

async function extractPdf(bytes: Uint8Array, pages?: string): Promise<Extracted> {
  const { getDocumentProxy, extractText } = await import("unpdf");
  const pdf = await getDocumentProxy(bytes);
  const selected = parsePages(pages);
  const { totalPages, text } = await extractText(pdf, { mergePages: false, pages: selected });
  const numbers = selected ? selected.filter((n) => n <= totalPages) : Array.from({ length: totalPages }, (_, i) => i + 1);
  const body = text.map((t, i) => `--- page ${numbers[i]} of ${totalPages} ---\n${t.trim()}`).join("\n\n");
  const chars = text.reduce((n, t) => n + t.trim().length, 0);
  const info: Record<string, unknown> = { total_pages: totalPages, pages_returned: numbers.length };
  if (chars < 20 * Math.max(1, numbers.length)) {
    info.note =
      "Little or no text layer: this PDF is probably scanned images. Use get_download_link to fetch the PDF and read it with a vision-capable tool.";
  }
  return { kind: "text", format: "pdf-text", text: body, info };
}

async function extractSheet(bytes: Uint8Array, sheet?: string): Promise<Extracted> {
  const XLSX = await import("xlsx");
  const wb = XLSX.read(bytes, { type: "array", cellDates: true });
  const names = wb.SheetNames;
  const chosen = sheet ? names.filter((n) => n.toLowerCase() === sheet.toLowerCase()) : names;
  if (sheet && !chosen.length) {
    return { kind: "text", format: "csv", text: "", info: { sheets: names, error: `No sheet named "${sheet}"` } };
  }
  const parts = chosen.map((n) => {
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[n], { blankrows: false });
    return `--- sheet: ${n} ---\n${csv}`;
  });
  return { kind: "text", format: "csv", text: parts.join("\n\n"), info: { sheets: names } };
}

async function extractDocx(bytes: Uint8Array): Promise<Extracted> {
  const mammoth = (await import("mammoth")).default ?? (await import("mammoth"));
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const res = await (mammoth as { extractRawText(i: { arrayBuffer: ArrayBuffer }): Promise<{ value: string }> }).extractRawText({
    arrayBuffer: ab as ArrayBuffer,
  });
  return { kind: "text", format: "docx-text", text: res.value.replace(/\n{3,}/g, "\n\n").trim() };
}

async function extractImage(file: FileMeta, obj: R2ObjectBody, env: Env): Promise<Extracted> {
  const ct = file.content_type.toLowerCase();
  // Downscale large or unusual images with Cloudflare Images when it is bound.
  if (env.IMAGES && (file.size > 1_500_000 || !AGENT_IMAGE_TYPES.has(ct))) {
    try {
      const out = await env.IMAGES.input(obj.body)
        .transform({ width: 2000, height: 2000, fit: "scale-down" })
        .output({ format: "image/jpeg", quality: 82 });
      const bytes = new Uint8Array(await new Response(out.image()).arrayBuffer());
      return {
        kind: "image",
        mimeType: "image/jpeg",
        data: toBase64(bytes),
        info: { resized: true, original_bytes: file.size, returned_bytes: bytes.length },
      };
    } catch (err) {
      if (!AGENT_IMAGE_TYPES.has(ct) || file.size > MAX_IMAGE_BYTES) {
        return { kind: "unsupported", reason: `Could not convert this image (${(err as Error).message}). Use get_download_link instead.` };
      }
      // Fall through: the stream was consumed, so re-read below.
      const again = await env.BUCKET.get(file.r2_key);
      if (!again) return { kind: "unsupported", reason: "File missing from storage" };
      obj = again;
    }
  }
  if (!AGENT_IMAGE_TYPES.has(ct)) return { kind: "unsupported", reason: `Images of type ${ct} can't be returned inline. Use get_download_link.` };
  if (file.size > MAX_IMAGE_BYTES)
    return { kind: "unsupported", reason: `Image is ${(file.size / 1e6).toFixed(1)} MB, too large to return inline. Use get_download_link.` };
  const bytes = new Uint8Array(await obj.arrayBuffer());
  return { kind: "image", mimeType: ct, data: toBase64(bytes) };
}

export async function extractFile(
  file: FileMeta,
  obj: R2ObjectBody,
  env: Env,
  opts: { pages?: string; sheet?: string } = {}
): Promise<Extracted> {
  const kind = classify(file);
  switch (kind) {
    case "image":
      return extractImage(file, obj, env);
    case "pdf":
      return extractPdf(new Uint8Array(await obj.arrayBuffer()), opts.pages);
    case "spreadsheet":
      return extractSheet(new Uint8Array(await obj.arrayBuffer()), opts.sheet);
    case "docx":
      return extractDocx(new Uint8Array(await obj.arrayBuffer()));
    case "text": {
      const text = await obj.text();
      return { kind: "text", format: extOf(file.filename) || "text", text };
    }
    default:
      return {
        kind: "unsupported",
        reason: `No text can be extracted from ${kind} files (${file.content_type}). Use get_download_link to fetch the raw bytes.`,
      };
  }
}
