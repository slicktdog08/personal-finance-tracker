import "server-only";
import { db } from "@/server/db";
import { accountBalances, accounts } from "@/server/db/schema";
import { BALANCE_SOURCES } from "@/constants/enums";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { toNum } from "@/server/lib/money";
import { orderSnapshots } from "@/server/lib/balance-priority";

// Reading, voiding and correcting account_balances. A snapshot's balance is never edited and a
// row is never deleted: a wrong one is voided, and a replacement points back at it through the
// old row's `replaced_by_id`. Which of several same-day rows counts is decided in
// lib/balance-priority.ts.

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Q = typeof db | Tx;
type Row = typeof accountBalances.$inferSelect;

/** Live snapshots matching `where`, ordered so the last one on or before a day is the one that counts. */
export async function liveSnapshots(where?: SQL, q: Q = db): Promise<Row[]> {
  return orderSnapshots(await q.select().from(accountBalances).where(and(isNull(accountBalances.voidedAt), where)));
}

/** Void `ids`; `replacedById` names the row that took their place, when one did. */
export async function voidSnapshots(q: Q, ids: number[], reason: string, replacedById: number | null = null): Promise<void> {
  if (!ids.length) return;
  await q
    .update(accountBalances)
    .set({ voidedAt: sql`CURRENT_TIMESTAMP`, voidReason: reason.slice(0, 255), replacedById })
    .where(and(inArray(accountBalances.id, ids), isNull(accountBalances.voidedAt)));
}

/** Insert `next` and void `old` in its favour. Call inside a transaction. */
export async function supersedeSnapshot(tx: Tx, old: Pick<Row, "id">, next: typeof accountBalances.$inferInsert, reason: string): Promise<number> {
  const [{ id }] = await tx.insert(accountBalances).values(next).$returningId();
  await voidSnapshots(tx, [old.id], reason, id);
  return id;
}

/**
 * Dates of `rows` (one account's, voided included) where a person removed or corrected a
 * snapshot. Sync and imports leave these alone, so a rejected figure can't come back. A row that
 * was merely superseded (by a later sync, a re-import, a move or a merge) doesn't count.
 */
export function heldDates(rows: Pick<Row, "id" | "asOf" | "source" | "voidedAt" | "replacedById">[]): Set<string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Set<string>();
  for (const r of rows) {
    if (!r.voidedAt) continue;
    if (r.replacedById == null || byId.get(r.replacedById)?.source === BALANCE_SOURCES.advisor) out.add(r.asOf);
  }
  return out;
}

/** Ids of live rows that are a statement's balance, or a correction of one. */
export function statementRowIds(rows: Pick<Row, "id" | "source" | "voidedAt" | "replacedById">[]): Set<number> {
  const replaced = new Map<number, typeof rows>();
  for (const r of rows) if (r.replacedById != null) replaced.set(r.replacedById, [...(replaced.get(r.replacedById) ?? []), r]);
  const isStatement = (r: (typeof rows)[number], depth = 0): boolean =>
    r.source === BALANCE_SOURCES.statement ||
    (r.source === BALANCE_SOURCES.advisor && depth < 50 && (replaced.get(r.id) ?? []).some((p) => isStatement(p, depth + 1)));
  return new Set(rows.filter((r) => !r.voidedAt && isStatement(r)).map((r) => r.id));
}

export type SnapshotEdit = { ok: true; before: Row; after: Row; replacement: Row | null } | { ok: false; error: string; extra?: Record<string, unknown> };

const cents = (v: string | number) => Math.round(Number(v) * 100);

// Locks the row for the rest of the transaction, so two edits can't both pass the balance check.
async function lockRow(tx: Tx, id: number, expectedBalance: number): Promise<{ row: Row } | { error: string; extra?: Record<string, unknown> }> {
  const [row] = await tx.select().from(accountBalances).where(eq(accountBalances.id, id)).for("update");
  if (!row) return { error: `No balance snapshot with id ${id}.` };
  if (cents(row.balance) !== cents(expectedBalance)) {
    return {
      error: `Snapshot ${id} doesn't hold the expected balance. Nothing was changed; read it again with get_balance_history.`,
      extra: { expectedBalance, currentBalance: toNum(row.balance) },
    };
  }
  return { row };
}

const reread = async (tx: Tx, id: number) => (await tx.select().from(accountBalances).where(eq(accountBalances.id, id)))[0];
const alreadyVoided = (r: Row) => ({
  ok: false as const,
  error: `Snapshot ${r.id} is already voided. Nothing was changed.`,
  extra: { voidReason: r.voidReason, replacedById: r.replacedById },
});

/** Void a snapshot and put a corrected one in its place: same account, date, limit, APR and minimum. */
export async function correctSnapshot(id: number, expectedBalance: number, newBalance: number, reason: string): Promise<SnapshotEdit> {
  return db.transaction(async (tx): Promise<SnapshotEdit> => {
    const got = await lockRow(tx, id, expectedBalance);
    if ("error" in got) return { ok: false, ...got };
    const { row } = got;
    if (row.voidedAt) return alreadyVoided(row);
    if (cents(newBalance) === cents(row.balance)) return { ok: false, error: "newBalance is the same as the current balance. Nothing was changed." };
    const newId = await supersedeSnapshot(
      tx,
      row,
      {
        accountId: row.accountId,
        asOf: row.asOf,
        balance: newBalance.toFixed(2),
        creditLimit: row.creditLimit,
        apr: row.apr,
        minPayment: row.minPayment,
        note: `Correction: ${reason}`.slice(0, 255),
        source: BALANCE_SOURCES.advisor,
      },
      reason,
    );
    return { ok: true, before: row, after: await reread(tx, id), replacement: await reread(tx, newId) };
  });
}

/** Void a snapshot (soft delete), or with `undo` restore one. */
export async function voidSnapshot(id: number, expectedBalance: number, reason: string, undo = false): Promise<SnapshotEdit> {
  return db.transaction(async (tx): Promise<SnapshotEdit> => {
    const got = await lockRow(tx, id, expectedBalance);
    if ("error" in got) return { ok: false, ...got };
    const { row } = got;
    if (!undo) {
      if (row.voidedAt) return alreadyVoided(row);
      await voidSnapshots(tx, [id], reason);
      return { ok: true, before: row, after: await reread(tx, id), replacement: null };
    }
    if (!row.voidedAt) return { ok: false, error: `Snapshot ${id} isn't voided. Nothing was changed.` };
    // Restoring a row whose replacement still stands would leave two answers for the date.
    const seen = new Set([id]);
    for (let next = row.replacedById; next != null && !seen.has(next); ) {
      seen.add(next);
      const [r] = await tx.select().from(accountBalances).where(eq(accountBalances.id, next)).for("update");
      if (r && !r.voidedAt) {
        return {
          ok: false,
          error: `Snapshot ${id} was replaced by ${r.id}, which is still active. Void ${r.id} first, then undo this one. Nothing was changed.`,
          extra: { replacedById: r.id, replacementBalance: toNum(r.balance) },
        };
      }
      next = r?.replacedById ?? null;
    }
    await tx.update(accountBalances).set({ voidedAt: null, voidReason: null, replacedById: null }).where(eq(accountBalances.id, id));
    return { ok: true, before: row, after: await reread(tx, id), replacement: null };
  });
}

/** A snapshot's account, for the write tools' output. */
export async function snapshotAccount(id: number) {
  const [r] = await db
    .select({ accountId: accounts.id, label: accounts.label, accountNumber: accounts.accountNumber, asOf: accountBalances.asOf })
    .from(accountBalances)
    .innerJoin(accounts, eq(accounts.id, accountBalances.accountId))
    .where(eq(accountBalances.id, id));
  return r ?? null;
}
