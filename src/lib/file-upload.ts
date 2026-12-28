// Sending files to a server action: base64 payloads in request-sized batches. Shared by the
// PDF import wizard and the Documents uploader.

/** Chunked base64 so large files don't overflow String.fromCharCode's argument limit. */
export function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

// One request per batch. Base64 adds a third, and the request passes through proxy.ts, whose
// body buffer defaults to 10MB (raised in next.config.ts) — so ~6MB of files per request stays
// clear of it either way. A single bigger file goes alone.
export const BATCH_BYTES = 6 * 1024 * 1024;
export const BATCH_FILES = 8;

export function batchFiles(files: File[], maxBytes = BATCH_BYTES, maxFiles = BATCH_FILES): File[][] {
  const out: File[][] = [];
  let cur: File[] = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length && (bytes + f.size > maxBytes || cur.length >= maxFiles)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.size;
  }
  if (cur.length) out.push(cur);
  return out;
}

export async function toPayload(files: File[]): Promise<{ name: string; dataB64: string }[]> {
  return Promise.all(files.map(async (f) => ({ name: f.name, dataB64: toBase64(await f.arrayBuffer()) })));
}
