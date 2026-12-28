import { randomUUID } from "crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/server/db";
import { documents, documentStatements, type DocumentRow } from "@/server/db/schema";
import { decryptDocument, encryptDocument, hasDocumentKey, sha256Hex } from "./crypto";
import { configuredBackend, documentStore, type StorageBackend } from "./storage";
import { MAX_DOCUMENT_BYTES, sniffMime, type DocumentKind } from "./sniff";

// The documents vault: encrypt + write a file to the configured store and record it; read it
// back (verified); link statement documents to the accounts and import batches they produced.
// See planning/features/documents.md.

/** Storage is on only when the encryption key is configured — files are never kept unencrypted. */
export function documentsEnabled(): boolean {
  return hasDocumentKey();
}

export interface StoreInput {
  bytes: Uint8Array;
  filename: string;
  title?: string | null;
  kind?: DocumentKind;
  source: "import" | "upload" | "backfill";
  /** "pending" = held for an open import preview; swept unless a commit confirms it. */
  status?: "pending" | "stored";
  accountId?: number | null;
  institution?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  taxYear?: number | null;
  notes?: string | null;
}

export interface StoreResult {
  id: number;
  /** The same bytes were already stored; that document is reused and nothing is written. */
  existed: boolean;
}

function titleFrom(filename: string): string {
  return filename.replace(/\.[a-z0-9]{2,5}$/i, "").trim().slice(0, 255) || "Document";
}

export async function storeDocument(input: StoreInput): Promise<StoreResult> {
  if (!documentsEnabled()) throw new Error("Document storage is off: set DOCUMENT_ENCRYPTION_KEY.");
  const { bytes } = input;
  if (!bytes.length) throw new Error("Empty file");
  if (bytes.length > MAX_DOCUMENT_BYTES) throw new Error("File is larger than 25 MB");
  const mime = sniffMime(bytes);
  if (!mime) throw new Error("Only PDF, PNG, JPEG and HEIC files can be stored");

  const sha256 = sha256Hex(bytes);
  const found = await existingBySha(sha256);
  if (found) {
    await promote(found, input.status ?? "stored");
    return { id: found.id, existed: true };
  }

  const backend = configuredBackend();
  const store = documentStore(backend);
  const storageKey = `doc/${randomUUID()}`;
  const { blob, wrappedKey } = encryptDocument(bytes);
  await store.put(storageKey, blob);

  try {
    const [res] = await db.insert(documents).values({
      sha256,
      storageBackend: backend,
      storageKey,
      wrappedKey,
      byteSize: bytes.length,
      mimeType: mime,
      originalFilename: input.filename.slice(0, 255) || "document",
      title: (input.title?.trim() || titleFrom(input.filename)).slice(0, 255),
      kind: input.kind ?? "other",
      accountId: input.accountId ?? null,
      institution: input.institution?.slice(0, 64) ?? null,
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
      taxYear: input.taxYear ?? null,
      notes: input.notes ?? null,
      source: input.source,
      status: input.status ?? "stored",
    });
    return { id: res.insertId, existed: false };
  } catch (e) {
    // Lost a race with a concurrent upload of the same bytes: keep theirs, drop our blob.
    await store.delete(storageKey).catch(() => {});
    const raced = await existingBySha(sha256);
    if (raced) {
      await promote(raced, input.status ?? "stored");
      return { id: raced.id, existed: true };
    }
    throw e;
  }
}

async function existingBySha(sha256: string): Promise<DocumentRow | undefined> {
  const [row] = await db.select().from(documents).where(eq(documents.sha256, sha256)).limit(1);
  return row;
}

// A pending document re-stored as "stored" (a manual upload of a file a preview is holding)
// becomes permanent; a stored one never goes back to pending. Re-read while still pending, its
// day starts over, so the sweep can't take it from under the preview that just opened.
async function promote(row: DocumentRow, status: "pending" | "stored"): Promise<void> {
  if (row.status !== "pending") return;
  await db
    .update(documents)
    .set(status === "stored" ? { status: "stored" } : { createdAt: sql`CURRENT_TIMESTAMP` })
    .where(eq(documents.id, row.id));
}

export async function getDocument(id: number): Promise<DocumentRow | undefined> {
  const [row] = await db.select().from(documents).where(eq(documents.id, id)).limit(1);
  return row;
}

/** Decrypt a document's bytes and check them against the hash recorded when it was stored. */
export async function readDocumentBytes(row: DocumentRow): Promise<Buffer> {
  const blob = await documentStore(row.storageBackend as StorageBackend).get(row.storageKey);
  const bytes = decryptDocument(blob, row.wrappedKey);
  if (sha256Hex(bytes) !== row.sha256) throw new Error("Document failed its integrity check");
  return bytes;
}

export interface StatementLink {
  accountId: number;
  importBatchId: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  institution?: string | null;
}

/**
 * Confirm a statement document: mark it stored, record one link per account it covers, and
 * fill in its statement metadata (kind, institution, period, and the account when it covers
 * just one). Re-linking the same account keeps an existing batch rather than blanking it.
 */
export async function linkStatementDocument(documentId: number, links: StatementLink[]): Promise<void> {
  const row = await getDocument(documentId);
  if (!row) return;
  for (const l of links) {
    await db
      .insert(documentStatements)
      .values({
        documentId,
        accountId: l.accountId,
        importBatchId: l.importBatchId,
        periodStart: l.periodStart,
        periodEnd: l.periodEnd,
      })
      .onDuplicateKeyUpdate({
        set: {
          importBatchId: sql`COALESCE(VALUES(import_batch_id), import_batch_id)`,
          periodStart: sql`COALESCE(VALUES(period_start), period_start)`,
          periodEnd: sql`COALESCE(VALUES(period_end), period_end)`,
        },
      });
  }
  const accountIds = [...new Set(links.map((l) => l.accountId))];
  const starts = links.map((l) => l.periodStart).filter((d): d is string => !!d).sort();
  const ends = links.map((l) => l.periodEnd).filter((d): d is string => !!d).sort();
  const institution = links.find((l) => l.institution)?.institution ?? null;
  await db
    .update(documents)
    .set({
      status: "stored",
      kind: row.kind === "other" ? "statement" : row.kind,
      accountId: row.accountId ?? (accountIds.length === 1 ? accountIds[0] : null),
      institution: row.institution ?? institution?.slice(0, 64) ?? null,
      periodStart: row.periodStart ?? starts[0] ?? null,
      periodEnd: row.periodEnd ?? ends[ends.length - 1] ?? null,
    })
    .where(eq(documents.id, documentId));
}

/** Remove a document: its blob, its row, and (by cascade) its statement links. */
export async function deleteDocument(id: number): Promise<boolean> {
  const row = await getDocument(id);
  if (!row) return false;
  await documentStore(row.storageBackend as StorageBackend).delete(row.storageKey);
  await db.delete(documents).where(eq(documents.id, id));
  return true;
}

/**
 * Drop files held for import previews that were never committed. Cheap enough to run on every
 * parse; returns how many went.
 */
export async function sweepPendingDocuments(maxAgeHours = 24): Promise<number> {
  const stale = await db
    .select({ id: documents.id, storageBackend: documents.storageBackend, storageKey: documents.storageKey })
    .from(documents)
    .where(
      and(
        eq(documents.status, "pending"),
        lt(documents.createdAt, sql`DATE_SUB(NOW(), INTERVAL ${maxAgeHours} HOUR)`),
      ),
    )
    .limit(200);
  if (!stale.length) return 0;
  for (const d of stale) {
    await documentStore(d.storageBackend as StorageBackend)
      .delete(d.storageKey)
      .catch(() => {});
  }
  await db.delete(documents).where(inArray(documents.id, stale.map((d) => d.id)));
  return stale.length;
}
