"use server";

import { and, between, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/server/db";
import { accountBalances, accounts, documents, documentStatements, importBatches, transactions } from "@/server/db/schema";
import { requireSession } from "@/server/auth/session";
import { isDemoMode } from "@/server/lib/demo/mode";
import { accountIdsByNumber } from "@/server/lib/account-aliases";
import { hashRows } from "@/server/lib/dedup";
import { extractPdf } from "@/server/lib/pdf/extract";
import { detectAndParse } from "@/server/lib/pdf/registry";
import { BALANCE_SOURCES } from "@/constants/enums";
import { accountName } from "@/server/documents";
import { classifyDocument, statementTitle } from "@/server/lib/documents/classify";
import { sniffMime } from "@/server/lib/documents/sniff";
import {
  batchFitsPeriod,
  defaultAction,
  describeFile,
  fileStatus,
  type BackfillAction,
  type BackfillSection,
  type FileStatus,
} from "@/server/lib/documents/backfill";
import {
  deleteDocument,
  documentsEnabled,
  getDocument,
  linkStatementDocument,
  readDocumentBytes,
  storeDocument,
} from "@/server/lib/documents/store";

// Backfill: attach statements that were imported before the documents vault existed. See
// src/server/lib/documents/backfill.ts for how a file is matched to what the import wrote.

export interface BackfillFile {
  name: string;
  ok: boolean;
  error?: string;
  documentId?: number;
  title?: string;
  status?: FileStatus;
  description?: string;
  /** What Apply does unless the user picks otherwise; null = the user must decide. */
  defaultAction?: BackfillAction | null;
  /** The file is already in Documents, linked to its statement accounts: nothing to do. */
  alreadyLinked?: boolean;
  institution?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  sections?: BackfillSection[];
}

interface Analysis {
  recognized: boolean;
  institution: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  sections: BackfillSection[];
}

async function analyze(name: string, bytes: Uint8Array): Promise<Analysis> {
  const none: Analysis = { recognized: false, institution: null, periodStart: null, periodEnd: null, sections: [] };
  if (sniffMime(bytes) !== "application/pdf") return none;
  let extracted;
  try {
    extracted = await extractPdf(new Uint8Array(bytes));
  } catch {
    return none;
  }
  const { parser, results } = detectAndParse(extracted.lines, extracted.text, extracted.items);
  if (!parser || !results.length) return none;

  const ids = await accountIdsByNumber();
  const acctRows = await db
    .select({ id: accounts.id, label: accounts.label, accountNumber: accounts.accountNumber, institution: accounts.institution })
    .from(accounts);
  const nameOf = new Map(acctRows.map((a) => [a.id, accountName(a)]));
  // Batches written from a file of this name, with the span and accounts of their rows.
  const byName = await db
    .select({
      id: importBatches.id,
      minDate: sql<string | null>`MIN(${transactions.txnDate})`,
      maxDate: sql<string | null>`MAX(${transactions.txnDate})`,
      accountId: sql<number | null>`MIN(${transactions.accountId})`,
    })
    .from(importBatches)
    .innerJoin(transactions, eq(transactions.importBatchId, importBatches.id))
    .where(eq(importBatches.filename, name.slice(0, 255)))
    .groupBy(importBatches.id);

  const sections: BackfillSection[] = [];
  for (const r of results) {
    const m = r.meta;
    let accountId = m.accountNumber ? (ids.get(m.accountNumber) ?? null) : null;
    const valid = r.txns.filter((t) => t.dateIso && t.amount != null);
    const hashes = hashRows(
      valid.map((t) => ({
        accountNumber: m.accountNumber,
        date: t.dateIso!,
        amount: t.amount!,
        description: t.description,
        direction: t.direction,
      })),
    );

    let matchedCount = 0;
    let batchIds: number[] = [];
    let match: BackfillSection["match"] = "none";
    if (hashes.length) {
      const found = await db
        .select({ hash: transactions.dedupHash, batchId: transactions.importBatchId, accountId: transactions.accountId })
        .from(transactions)
        .where(inArray(transactions.dedupHash, hashes));
      matchedCount = new Set(found.map((f) => f.hash)).size;
      // Most rows first: that batch is the one this statement produced.
      const counts = new Map<number, number>();
      for (const f of found) if (f.batchId) counts.set(f.batchId, (counts.get(f.batchId) ?? 0) + 1);
      batchIds = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
      if (matchedCount) {
        match = "rows";
        accountId ??= found.find((f) => f.accountId)?.accountId ?? null;
      }
    }
    if (match === "none" && valid.length) {
      // Same filename, inside the period — then the batch whose rows are this statement's rows
      // (date, amount, direction), so two accounts' "statement.pdf" for one month can't be confused.
      const fits = byName.filter(
        (b) => batchFitsPeriod(b, m.periodStart, m.periodEnd) && (accountId == null || b.accountId === accountId),
      );
      if (fits.length) {
        const batchRows = await db
          .select({ batchId: transactions.importBatchId, date: transactions.txnDate, amount: transactions.amount, direction: transactions.direction })
          .from(transactions)
          .where(inArray(transactions.importBatchId, fits.map((b) => b.id)));
        const want = valid.map((t) => `${t.dateIso}|${t.amount!.toFixed(2)}|${t.direction}`);
        const ranked = fits
          .map((b) => {
            const have = batchRows
              .filter((r) => r.batchId === b.id)
              .map((r) => `${r.date}|${Number(r.amount).toFixed(2)}|${r.direction}`);
            const pool = [...have];
            let hits = 0;
            for (const w of want) {
              const k = pool.indexOf(w);
              if (k >= 0) {
                hits++;
                pool.splice(k, 1);
              }
            }
            return { b, hits };
          })
          .sort((x, y) => y.hits - x.hits);
        const best = ranked[0];
        // A tie means two accounts' imports look alike: don't guess, let the user decide.
        const clear = best && (ranked.length === 1 || ranked[1].hits < best.hits);
        if (clear && best.hits * 2 >= want.length) {
          match = "filename";
          batchIds = [best.b.id];
          accountId ??= best.b.accountId;
          matchedCount = best.hits;
        }
      }
    }
    if (match === "none" && accountId && m.periodEnd && !valid.length) {
      const [bal] = await db
        .select({ id: accountBalances.id })
        .from(accountBalances)
        .where(
          and(
            eq(accountBalances.accountId, accountId),
            eq(accountBalances.asOf, m.periodEnd),
            inArray(accountBalances.source, [BALANCE_SOURCES.statement, BALANCE_SOURCES.statementDaily]),
          ),
        )
        .limit(1);
      if (bal) match = "balance";
    }
    if (match === "none" && accountId && m.periodStart && m.periodEnd) {
      const [{ n }] = await db
        .select({ n: sql<number>`COUNT(*)` })
        .from(transactions)
        .where(and(eq(transactions.accountId, accountId), between(transactions.txnDate, m.periodStart, m.periodEnd)));
      if (Number(n) > 0) match = "covered";
    }

    sections.push({
      accountNumber: m.accountNumber,
      accountId,
      accountName: accountId ? (nameOf.get(accountId) ?? null) : null,
      periodStart: m.periodStart,
      periodEnd: m.periodEnd,
      institution: m.institution,
      txnCount: valid.length,
      matchedCount,
      batchIds,
      match,
    });
  }
  const starts = sections.map((s) => s.periodStart).filter((d): d is string => !!d).sort();
  const ends = sections.map((s) => s.periodEnd).filter((d): d is string => !!d).sort();
  return {
    recognized: true,
    institution: results[0].meta.institution,
    periodStart: starts[0] ?? null,
    periodEnd: ends[ends.length - 1] ?? null,
    sections,
  };
}

/**
 * Read and match a batch of re-dropped statements. Each file is stored right away as pending
 * (so the bytes cross the wire once); Apply then confirms or drops it.
 */
export async function matchBackfill(files: { name: string; dataB64: string }[]): Promise<BackfillFile[]> {
  await requireSession();
  if (isDemoMode()) return files.map((f) => ({ name: f.name, ok: false, error: "Turned off in the demo." }));
  if (!documentsEnabled()) {
    return files.map((f) => ({ name: f.name, ok: false, error: "Document storage is off: set DOCUMENT_ENCRYPTION_KEY." }));
  }
  const out: BackfillFile[] = [];
  for (const f of files) {
    try {
      const bytes = new Uint8Array(Buffer.from(f.dataB64, "base64"));
      if (!sniffMime(bytes)) {
        out.push({ name: f.name, ok: false, error: "Only PDF, PNG, JPEG and HEIC files can be stored." });
        continue;
      }
      const a = await analyze(f.name, bytes);
      const title = a.recognized ? statementTitle(a.institution, a.periodEnd) : classifyDocument(f.name).title;
      const stored = await storeDocument({
        bytes,
        filename: f.name,
        title,
        kind: a.recognized ? "statement" : classifyDocument(f.name).kind,
        source: "backfill",
        status: "pending",
        institution: a.institution,
        periodStart: a.periodStart,
        periodEnd: a.periodEnd,
      });
      const row = await getDocument(stored.id);
      const links = await db
        .select({ accountId: documentStatements.accountId, batchId: documentStatements.importBatchId })
        .from(documentStatements)
        .where(eq(documentStatements.documentId, stored.id));
      // Kept already (an import, or an upload on /documents). Still worth attaching if one of its
      // sections has an import the document isn't linked to yet.
      const needsAttach = a.sections.some(
        (sec) => sec.accountId && sec.batchIds.length && !links.some((l) => l.accountId === sec.accountId && l.batchId),
      );
      const alreadyLinked = row?.status === "stored" && !needsAttach;
      const status = fileStatus(a.sections, a.recognized);
      out.push({
        name: f.name,
        ok: true,
        documentId: stored.id,
        title: row?.title ?? title ?? f.name,
        status,
        description: alreadyLinked ? "Already in Documents" : describeFile(status, a.sections),
        defaultAction: defaultAction(status, alreadyLinked),
        alreadyLinked,
        institution: a.institution,
        periodStart: a.periodStart,
        periodEnd: a.periodEnd,
        sections: a.sections,
      });
    } catch (e) {
      out.push({ name: f.name, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export interface BackfillDecision {
  documentId: number;
  action: BackfillAction;
}

export interface BackfillApplyResult {
  attached: number;
  stored: number;
  skipped: number;
  errors: string[];
}

/**
 * Carry out the user's decisions. The matches are worked out again from the stored file itself,
 * so nothing the browser sends decides which accounts or imports a document is linked to.
 * "import" leaves the file pending: the Import page reuses it when that statement is committed.
 */
export async function applyBackfill(decisions: BackfillDecision[]): Promise<BackfillApplyResult> {
  await requireSession();
  const res: BackfillApplyResult = { attached: 0, stored: 0, skipped: 0, errors: [] };
  if (isDemoMode() || !documentsEnabled()) return { ...res, errors: ["Document storage is unavailable."] };

  for (const d of decisions) {
    if (!(Number.isInteger(d.documentId) && d.documentId > 0) || d.action === "import") continue;
    try {
      const row = await getDocument(d.documentId);
      if (!row) continue;
      if (d.action === "skip") {
        // Only a file this backfill added is removed; one already kept stays.
        if (row.status === "pending") await deleteDocument(row.id);
        res.skipped++;
        continue;
      }
      const a = await analyze(row.originalFilename, await readDocumentBytes(row));
      const placed = a.sections.filter((s) => s.accountId != null);
      if (placed.length) {
        await linkStatementDocument(
          row.id,
          placed.map((s) => ({
            accountId: s.accountId!,
            // "store" keeps the statement with its account without claiming an import.
            importBatchId: d.action === "attach" ? (s.batchIds[0] ?? null) : null,
            periodStart: s.periodStart,
            periodEnd: s.periodEnd,
            institution: s.institution,
          })),
        );
      } else {
        await db.update(documents).set({ status: "stored" }).where(eq(documents.id, row.id));
      }
      if (d.action === "attach") res.attached++;
      else res.stored++;
    } catch (e) {
      res.errors.push(`Document ${d.documentId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  revalidatePath("/documents");
  revalidatePath("/accounts");
  revalidatePath("/debts");
  revalidatePath("/transactions");
  return res;
}
