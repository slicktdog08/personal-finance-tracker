// What a document upload is allowed to be, decided from its bytes — never the extension or
// the browser's claimed type. Anything else is refused.

export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

export const DOCUMENT_KINDS = ["statement", "tax", "loan", "insurance", "receipt", "other"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

export function isDocumentKind(v: unknown): v is DocumentKind {
  return typeof v === "string" && (DOCUMENT_KINDS as readonly string[]).includes(v);
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) =>
  b.length >= at + sig.length && sig.every((x, i) => b[at + i] === x);

/** The MIME type of an allowed upload, or null when the bytes are none of them. */
export function sniffMime(b: Uint8Array): string | null {
  // PDF: "%PDF-" within the first 1 KB (some generators put junk before it).
  const head = Buffer.from(b.subarray(0, 1024)).toString("latin1");
  if (head.includes("%PDF-")) return "application/pdf";
  if (startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(b, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // ISO-BMFF "ftyp" box with a HEIF brand (iPhone photos).
  if (startsWith(b, [0x66, 0x74, 0x79, 0x70], 4)) {
    const brand = Buffer.from(b.subarray(8, 12)).toString("latin1");
    if (["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"].includes(brand)) return "image/heic";
  }
  return null;
}

/** A download filename that is safe inside a Content-Disposition header. */
export function safeFilename(name: string): string {
  const cleaned = name
    .replace(/[\\/]/g, "_")
    .replace(/[\u0000-\u001f\u007f"]/g, "")
    .trim();
  return cleaned.slice(0, 200) || "document";
}

/** Content-Disposition with an ASCII fallback and the UTF-8 name (RFC 6266 / 5987). */
export function contentDisposition(name: string, inline: boolean): string {
  const safe = safeFilename(name);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}
