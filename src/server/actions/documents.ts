"use server";

import { inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/server/db";
import { documents } from "@/server/db/schema";
import { requireSession } from "@/server/auth/session";
import { isDemoMode } from "@/server/lib/demo/mode";
import { accountIdsByNumber } from "@/server/lib/account-aliases";
import { extractPdf } from "@/server/lib/pdf/extract";
import { detectAndParse } from "@/server/lib/pdf/registry";
import { classifyDocument, statementTitle } from "@/server/lib/documents/classify";
import { isDocumentKind, sniffMime, type DocumentKind } from "@/server/lib/documents/sniff";
import {
  deleteDocument,
  documentsEnabled,
  linkStatementDocument,
  storeDocument,
  type StatementLink,
} from "@/server/lib/documents/store";

// Write side of /documents: multi-file upload (with a first guess at what each file is),
// metadata edits one at a time or in bulk, and delete.

const DEMO_DISABLED = "Uploading documents is turned off in the demo.";
const OFF = "Document storage is off. Set DOCUMENT_ENCRYPTION_KEY (see docs/documents.md).";

export interface UploadFileInput {
  name: string;
  dataB64: string;
}

export interface UploadResult {
  name: string;
  ok: boolean;
  id?: number;
  /** The same file was already stored; the existing document is returned unchanged. */
  existed?: boolean;
  error?: string;
}

interface Guess {
  kind: DocumentKind;
  title: string | null;
  taxYear: number | null;
  institution: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  links: StatementLink[];
}

// What a file is: a statement a parser recognises (with its accounts and period), else a guess
// from its name and text. Never creates accounts — an unknown account number is left unlinked.
async function guess(name: string, bytes: Uint8Array, mime: string): Promise<Guess> {
  let text = "";
  if (mime === "application/pdf") {
    try {
      // A copy: pdf.js may detach the buffer it reads.
      const extracted = await extractPdf(new Uint8Array(bytes));
      text = extracted.text;
      const { parser, results } = detectAndParse(extracted.lines, extracted.text, extracted.items);
      if (parser && results.length) {
        const ids = await accountIdsByNumber();
        const links: StatementLink[] = [];
        for (const r of results) {
          const id = r.meta.accountNumber ? ids.get(r.meta.accountNumber) : undefined;
          if (id) {
            links.push({
              accountId: id,
              importBatchId: null,
              periodStart: r.meta.periodStart,
              periodEnd: r.meta.periodEnd,
              institution: r.meta.institution,
            });
          }
        }
        const m = results[0].meta;
        const starts = results.map((r) => r.meta.periodStart).filter((d): d is string => !!d).sort();
        const ends = results.map((r) => r.meta.periodEnd).filter((d): d is string => !!d).sort();
        return {
          kind: "statement",
          title: statementTitle(m.institution, ends[ends.length - 1] ?? null),
          taxYear: null,
          institution: m.institution,
          periodStart: starts[0] ?? null,
          periodEnd: ends[ends.length - 1] ?? null,
          links,
        };
      }
    } catch {
      // Unreadable text (a scan, an encrypted PDF): store it anyway, classified by name.
    }
  }
  const c = classifyDocument(name, text);
  return { kind: c.kind, title: c.title, taxYear: c.taxYear, institution: null, periodStart: null, periodEnd: null, links: [] };
}

/** Store several files. One failure never stops the rest; each file reports its own result. */
export async function uploadDocuments(files: UploadFileInput[]): Promise<UploadResult[]> {
  await requireSession();
  if (isDemoMode()) return files.map((f) => ({ name: f.name, ok: false, error: DEMO_DISABLED }));
  if (!documentsEnabled()) return files.map((f) => ({ name: f.name, ok: false, error: OFF }));

  const out: UploadResult[] = [];
  for (const f of files) {
    try {
      const bytes = new Uint8Array(Buffer.from(f.dataB64, "base64"));
      const mime = sniffMime(bytes);
      if (!mime) {
        out.push({ name: f.name, ok: false, error: "Only PDF, PNG, JPEG and HEIC files can be stored." });
        continue;
      }
      const g = await guess(f.name, bytes, mime);
      const res = await storeDocument({
        bytes,
        filename: f.name,
        title: g.title,
        kind: g.kind,
        source: "upload",
        status: "stored",
        accountId: g.links.length === 1 ? g.links[0].accountId : null,
        institution: g.institution,
        periodStart: g.periodStart,
        periodEnd: g.periodEnd,
        taxYear: g.taxYear,
      });
      // A file already in the vault keeps its own details and links.
      if (!res.existed && g.links.length) await linkStatementDocument(res.id, g.links);
      out.push({ name: f.name, ok: true, id: res.id, existed: res.existed });
    } catch (e) {
      out.push({ name: f.name, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  revalidatePath("/documents");
  revalidatePath("/accounts");
  return out;
}

export interface DocumentPatch {
  title?: string;
  kind?: string;
  accountId?: number | null;
  taxYear?: number | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  notes?: string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Edit details on one or many documents at once (the bulk bar sends several ids). */
export async function updateDocuments(ids: number[], patch: DocumentPatch): Promise<{ ok: boolean; error?: string }> {
  await requireSession();
  if (isDemoMode()) return { ok: false, error: DEMO_DISABLED };
  const targets = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))];
  if (!targets.length) return { ok: false, error: "No documents selected" };

  const set: Record<string, unknown> = {};
  if (patch.title !== undefined) {
    const t = patch.title.trim();
    if (!t) return { ok: false, error: "Enter a title" };
    set.title = t.slice(0, 255);
  }
  if (patch.kind !== undefined) {
    if (!isDocumentKind(patch.kind)) return { ok: false, error: "Unknown document type" };
    set.kind = patch.kind;
  }
  if (patch.accountId !== undefined) {
    if (patch.accountId !== null && !(Number.isInteger(patch.accountId) && patch.accountId > 0)) {
      return { ok: false, error: "Unknown account" };
    }
    set.accountId = patch.accountId;
  }
  if (patch.taxYear !== undefined) {
    const y = patch.taxYear;
    if (y !== null && !(Number.isInteger(y) && y >= 1990 && y <= 2100)) return { ok: false, error: "Enter a year like 2025" };
    set.taxYear = y;
  }
  for (const k of ["periodStart", "periodEnd"] as const) {
    if (patch[k] !== undefined) {
      const v = patch[k];
      if (v !== null && !ISO.test(v)) return { ok: false, error: "Dates must be YYYY-MM-DD" };
      set[k] = v;
    }
  }
  if (patch.notes !== undefined) set.notes = patch.notes?.trim() ? patch.notes.trim().slice(0, 4000) : null;
  if (!Object.keys(set).length) return { ok: true };

  await db.update(documents).set(set).where(inArray(documents.id, targets));
  revalidatePath("/documents");
  revalidatePath("/accounts");
  return { ok: true };
}

/** Permanently delete documents: the stored file and its record. Imported transactions stay. */
export async function deleteDocuments(ids: number[]): Promise<{ ok: boolean; deleted: number; error?: string }> {
  await requireSession();
  if (isDemoMode()) return { ok: false, deleted: 0, error: DEMO_DISABLED };
  let deleted = 0;
  for (const id of new Set(ids)) {
    if (!(Number.isInteger(id) && id > 0)) continue;
    if (await deleteDocument(id)) deleted++;
  }
  revalidatePath("/documents");
  revalidatePath("/accounts");
  return { ok: true, deleted };
}
