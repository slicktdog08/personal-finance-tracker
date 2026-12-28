import { getSession } from "@/server/auth/session";
import { documentsEnabled, getDocument, readDocumentBytes } from "@/server/lib/documents/store";
import { contentDisposition } from "@/server/lib/documents/sniff";

// The only way a stored document leaves the app: signed-in, decrypted here, streamed with
// headers that keep it out of every cache. There are no direct or presigned links to the store.
//
//   GET /api/documents/:id             view inline (the browser's PDF / image viewer)
//   GET /api/documents/:id?download=1  save as a file

export const dynamic = "force-dynamic";

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  if (!(await getSession())) return new Response("Unauthorized", { status: 401 });
  const { id: raw } = await ctx.params;
  const id = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (!id || !documentsEnabled()) return new Response("Not found", { status: 404 });

  const row = await getDocument(id);
  if (!row) return new Response("Not found", { status: 404 });

  let bytes: Buffer;
  try {
    bytes = await readDocumentBytes(row);
  } catch (e) {
    console.error(`[documents] could not read document ${id}:`, e);
    return new Response("This document could not be read from storage.", { status: 502 });
  }

  const download = new URL(request.url).searchParams.get("download") === "1";
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": row.mimeType,
      "Content-Length": String(bytes.length),
      "Content-Disposition": contentDisposition(row.originalFilename, !download),
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      // Rendered by the browser's own viewer: no scripts, no framing by other sites.
      "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'",
      "Referrer-Policy": "no-referrer",
    },
  });
}
