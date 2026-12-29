"use server";

import { db } from "@/server/db";
import { accounts, accountBalances, bills } from "@/server/db/schema";
import { eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { BALANCE_SOURCES, type BalanceSource } from "@/constants/enums";
import { requireSession } from "@/server/auth/session";
import { dropAlias, mergeAccounts, planAccountMerge, type MergeResult } from "@/server/lib/account-merge";
import { correctSnapshot, voidSnapshot, voidSnapshots, type SnapshotEdit } from "@/server/lib/balance-ledger";
import { moveBalanceSnapshots, type BalanceConflict, type BalanceMoveResult } from "@/server/lib/balance-move";

// A liability account (Credit/Loan) surfaces on /accounts, /debts, and /dashboard — all three
// are lenses over the same account_balances ledger, so every write refreshes all of them.
function revalidateLedger() {
  revalidatePath("/accounts");
  revalidatePath("/debts");
  revalidatePath("/dashboard");
}

export async function updateAccount(
  id: number,
  patch: {
    label?: string | null;
    institution?: string | null;
    accountType?: string | null;
    // Liability facts (Credit/Loan) — folded in from the old debts table.
    originalPrincipal?: number | null;
    openedOn?: string | null;
    notes?: string | null;
    active?: boolean;
    billId?: number | null;
  },
): Promise<void> {
  await requireSession();
  const set: Record<string, unknown> = {};
  if (patch.label !== undefined) set.label = patch.label || null;
  if (patch.institution !== undefined) set.institution = patch.institution || null;
  if (patch.accountType !== undefined) set.accountType = patch.accountType || null;
  if (patch.originalPrincipal !== undefined)
    set.originalPrincipal = patch.originalPrincipal == null ? null : String(patch.originalPrincipal);
  if (patch.openedOn !== undefined) set.openedOn = patch.openedOn || null;
  if (patch.notes !== undefined) set.notes = patch.notes || null;
  if (patch.active !== undefined) set.active = patch.active;
  if (patch.billId !== undefined) set.billId = patch.billId;
  if (Object.keys(set).length) await db.update(accounts).set(set).where(eq(accounts.id, id));
  revalidateLedger();
}

export async function createAccount(
  accountNumber: string,
  label: string | null,
  accountType: string | null,
): Promise<void> {
  await requireSession();
  await db
    .insert(accounts)
    .values({ accountNumber: accountNumber.trim(), label: label || null, accountType: accountType || null })
    .onDuplicateKeyUpdate({ set: { id: sql`id` } });
  // Adding it by hand says this number is its own account, whatever it was merged into before.
  await dropAlias(accountNumber.trim());
  revalidateLedger();
}

/** What merging `fromId` into `intoId` would move, drop and warn about. Changes nothing. */
export async function previewAccountMerge(fromId: number, intoId: number): Promise<MergeResult> {
  await requireSession();
  return planAccountMerge(fromId, intoId);
}

/**
 * Fold `fromId` into `intoId`: its history moves, its number becomes a former number of the
 * kept account, and the account itself is deleted. All or nothing; not reversible.
 */
export async function mergeAccount(fromId: number, intoId: number): Promise<MergeResult> {
  await requireSession();
  const res = await mergeAccounts(fromId, intoId);
  // Transactions, budgets, goals and rules all name accounts — refresh everything.
  if (res.ok) revalidatePath("/", "layout");
  return res;
}

/**
 * Move the chosen balance snapshots (balance, limit, APR, minimum payment) from one account to
 * another. Dates the destination already has are skipped or replaced, as asked. Reversible by
 * moving them back; with `replace`, the destination's own rows are voided, not deleted.
 */
export async function moveAccountBalances(
  ids: number[],
  fromId: number,
  intoId: number,
  conflict: BalanceConflict = "skip",
): Promise<BalanceMoveResult> {
  await requireSession();
  const res = await moveBalanceSnapshots(ids, fromId, intoId, conflict);
  // Balances feed net worth, debts, the budget's debt lines and the dashboard.
  if (res.ok) revalidatePath("/", "layout");
  return res;
}

// Create a liability account (a "debt") from a name. Manual liabilities (a card/loan you don't
// import transactions for) have no real account number, so we synthesize a short unique slug —
// it's just the display badge; the label carries the real name. If a bill with the same name
// exists and isn't already tied to an account, we link it (payment attribution / promote flow).
export async function createLiabilityAccount(
  name: string,
  accountType: "Credit" | "Loan",
): Promise<{ ok: boolean; error?: string; id?: number }> {
  await requireSession();
  const trimmed = name.trim();
  if (!trimmed) return { ok: false, error: "Enter a name" };

  const base = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "acct";
  let acctNum = base;
  for (let i = 1; ; i++) {
    const clash = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.accountNumber, acctNum))
      .limit(1);
    if (!clash.length) break;
    acctNum = (base.slice(0, 7) + i).slice(0, 8);
  }

  // Link a matching, unclaimed bill so payments attribute to this liability.
  const bill = await db
    .select({ id: bills.id })
    .from(bills)
    .where(eq(bills.name, trimmed))
    .limit(1);
  let billId: number | null = null;
  if (bill.length) {
    const taken = await db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.billId, bill[0].id))
      .limit(1);
    if (!taken.length) billId = bill[0].id;
  }

  const [{ id }] = await db
    .insert(accounts)
    .values({ accountNumber: acctNum, label: trimmed, accountType, billId })
    .$returningId();
  revalidateLedger();
  return { ok: true, id };
}

// Record a dated snapshot. Cash accounts pass only balance; liabilities also pass creditLimit
// (Credit) / apr / minPayment (blank → carry nothing for this snapshot; the query carries the
// last known value forward).
export async function addAccountBalance(
  accountId: number,
  balance: number,
  asOf: string,
  note: string | null,
  creditLimit?: number | null,
  apr?: number | null,
  minPayment?: number | null,
  source: BalanceSource = BALANCE_SOURCES.manual,
): Promise<void> {
  await requireSession();
  await db.insert(accountBalances).values({
    accountId,
    balance: String(balance),
    creditLimit: creditLimit == null ? null : String(creditLimit),
    apr: apr == null ? null : String(apr),
    minPayment: minPayment == null ? null : String(minPayment),
    asOf,
    note: note || null,
    source,
  });
  revalidateLedger();
}

// Removes a snapshot from every figure and list. The row itself is kept, voided, so the history
// stays auditable and a sync or re-import can't bring the figure back.
export async function deleteAccountBalance(id: number): Promise<void> {
  await requireSession();
  await voidSnapshots(db, [id], "Deleted in the app");
  revalidateLedger();
}

/** Replace a wrong snapshot with a corrected one; refused if its balance isn't `expectedBalance`. */
export async function correctAccountBalance(id: number, expectedBalance: number, newBalance: number, reason: string): Promise<SnapshotEdit> {
  await requireSession();
  const res = await correctSnapshot(id, expectedBalance, newBalance, reason);
  if (res.ok) revalidatePath("/", "layout");
  return res;
}

/** Void a snapshot, or restore one with `undo`; same `expectedBalance` check. */
export async function voidAccountBalance(id: number, expectedBalance: number, reason: string, undo = false): Promise<SnapshotEdit> {
  await requireSession();
  const res = await voidSnapshot(id, expectedBalance, reason, undo);
  if (res.ok) revalidatePath("/", "layout");
  return res;
}
