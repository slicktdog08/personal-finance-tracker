import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "@/server/db";
import { accounts, documents, documentStatements } from "@/server/db/schema";
import { requireSession } from "@/server/auth/session";
import { documentsEnabled } from "@/server/lib/documents/store";
import { configuredBackend } from "@/server/lib/documents/storage";
import type { DocumentKind } from "@/server/lib/documents/sniff";

// Read side of the documents vault: the list on /documents and the per-account statement lists.

export interface DocumentAccountRef {
  id: number;
  name: string;
}

export interface DocumentListItem {
  id: number;
  title: string;
  originalFilename: string;
  kind: DocumentKind;
  mimeType: string;
  byteSize: number;
  accountId: number | null;
  institution: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  taxYear: number | null;
  notes: string | null;
  source: string;
  createdAt: string;
  /** The year it files under: tax year, else the period's end, else when it was added. */
  year: number;
  /** Accounts this statement covers (one per account section of the PDF). */
  statementAccounts: DocumentAccountRef[];
}

export interface DocumentsOverview {
  enabled: boolean;
  backend: string | null;
  items: DocumentListItem[];
  accounts: DocumentAccountRef[];
  totalBytes: number;
}

export function accountName(a: { label: string | null; accountNumber: string; institution?: string | null }): string {
  const label = a.label?.trim();
  if (label) return a.accountNumber ? `${label} ··${a.accountNumber}` : label;
  return [a.institution, a.accountNumber ? `··${a.accountNumber}` : null].filter(Boolean).join(" ") || "Account";
}

const ymd = (d: Date | string | null) => (d ? new Date(d).toISOString() : new Date(0).toISOString());

export async function getDocumentsOverview(): Promise<DocumentsOverview> {
  await requireSession();
  const enabled = documentsEnabled();
  let backend: string | null = null;
  try {
    backend = configuredBackend();
  } catch {
    backend = null;
  }
  const acctRows = await db
    .select({ id: accounts.id, label: accounts.label, accountNumber: accounts.accountNumber, institution: accounts.institution })
    .from(accounts)
    .orderBy(asc(accounts.label), asc(accounts.accountNumber));
  const names = new Map(acctRows.map((a) => [a.id, accountName(a)]));

  const rows = await db
    .select()
    .from(documents)
    .where(eq(documents.status, "stored"))
    .orderBy(desc(documents.periodEnd), desc(documents.createdAt));
  const links = rows.length
    ? await db
        .select({ documentId: documentStatements.documentId, accountId: documentStatements.accountId })
        .from(documentStatements)
        .where(inArray(documentStatements.documentId, rows.map((r) => r.id)))
    : [];
  const linksByDoc = new Map<number, DocumentAccountRef[]>();
  for (const l of links) {
    const list = linksByDoc.get(l.documentId) ?? [];
    list.push({ id: l.accountId, name: names.get(l.accountId) ?? "Account" });
    linksByDoc.set(l.documentId, list);
  }

  const items: DocumentListItem[] = rows.map((r) => {
    const created = ymd(r.createdAt);
    return {
      id: r.id,
      title: r.title,
      originalFilename: r.originalFilename,
      kind: r.kind as DocumentKind,
      mimeType: r.mimeType,
      byteSize: r.byteSize,
      accountId: r.accountId,
      institution: r.institution,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      taxYear: r.taxYear,
      notes: r.notes,
      source: r.source,
      createdAt: created,
      year: r.taxYear ?? (r.periodEnd ? Number(r.periodEnd.slice(0, 4)) : Number(created.slice(0, 4))),
      statementAccounts: linksByDoc.get(r.id) ?? [],
    };
  });
  // Newest year first; within a year, latest period / most recently added first.
  items.sort(
    (a, b) =>
      b.year - a.year ||
      (b.periodEnd ?? "").localeCompare(a.periodEnd ?? "") ||
      b.createdAt.localeCompare(a.createdAt),
  );

  return {
    enabled,
    backend,
    items,
    accounts: acctRows.map((a) => ({ id: a.id, name: names.get(a.id)! })),
    totalBytes: rows.reduce((n, r) => n + r.byteSize, 0),
  };
}

export interface AccountStatement {
  documentId: number;
  title: string;
  periodStart: string | null;
  periodEnd: string | null;
}

/** Stored statements per account, newest period first — for the account cards. */
export async function getStatementsByAccount(): Promise<Map<number, AccountStatement[]>> {
  await requireSession();
  const out = new Map<number, AccountStatement[]>();
  if (!documentsEnabled()) return out;
  const rows = await db
    .select({
      accountId: documentStatements.accountId,
      documentId: documentStatements.documentId,
      periodStart: documentStatements.periodStart,
      periodEnd: documentStatements.periodEnd,
      title: documents.title,
    })
    .from(documentStatements)
    .innerJoin(documents, eq(documents.id, documentStatements.documentId))
    .where(eq(documents.status, "stored"))
    .orderBy(desc(documentStatements.periodEnd));
  const seen = new Set<string>();
  const add = (accountId: number, st: AccountStatement) => {
    const key = `${accountId}:${st.documentId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const list = out.get(accountId) ?? [];
    list.push(st);
    out.set(accountId, list);
  };
  for (const r of rows) add(r.accountId, { documentId: r.documentId, title: r.title, periodStart: r.periodStart, periodEnd: r.periodEnd });
  // Statements filed under an account by hand (uploaded, then given an account on /documents).
  const manual = await db
    .select({ id: documents.id, accountId: documents.accountId, title: documents.title, periodStart: documents.periodStart, periodEnd: documents.periodEnd })
    .from(documents)
    .where(and(eq(documents.status, "stored"), eq(documents.kind, "statement"), isNotNull(documents.accountId)));
  for (const d of manual) add(d.accountId!, { documentId: d.id, title: d.title, periodStart: d.periodStart, periodEnd: d.periodEnd });
  for (const list of out.values()) list.sort((a, b) => (b.periodEnd ?? "").localeCompare(a.periodEnd ?? ""));
  return out;
}

/** The stored statement behind each import batch, for "View statement" on transactions. */
export async function getStatementDocsByBatch(batchIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  const ids = [...new Set(batchIds.filter((b) => b > 0))];
  if (!ids.length || !documentsEnabled()) return out;
  const rows = await db
    .select({ batchId: documentStatements.importBatchId, documentId: documentStatements.documentId })
    .from(documentStatements)
    .innerJoin(documents, eq(documents.id, documentStatements.documentId))
    .where(inArray(documentStatements.importBatchId, ids));
  for (const r of rows) if (r.batchId != null && r.documentId) out.set(r.batchId, r.documentId);
  return out;
}
