import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/server";
import { db } from "@/server/db";
import { accountBalances, accounts, budgetLines, budgets, periods, syncAccounts } from "@/server/db/schema";
import { addAccountBalance, deleteAccountBalance } from "@/server/actions/accounts";
import { rebalanceBudget } from "@/server/actions/budget";
import { commitImport } from "@/server/actions/import";
import { commitPdfStatements } from "@/server/actions/pdf-import";
import { createTransaction } from "@/server/actions/transactions";
import { registerReadTools } from "@/server/mcp/tools-read";
import { registerWriteTools } from "@/server/mcp/tools-write";
import { serverInstructions } from "@/server/mcp/server";
import { completeEnrollment, runSync } from "@/server/lib/sync/sync";
import {
  getAccountBalances,
  getAccountBalanceTrends,
  getBalancesForAccount,
  getBalanceTrends,
  getCashHeldByPeriod,
  getCashOnHand,
  getDailyBalanceTrends,
  getDailyCashOnHand,
  getDataCoverageCounts,
  getDebtInputs,
  getLiabilityAccounts,
  getLiabilityLedger,
  getLiabilityStartBalances,
  getRetirementAccounts,
  getRolledCashOnHand,
  paceLedger,
} from "@/server/queries";
import { ensureDataPeriods } from "@/server/periods";
import { acct, closePool, daysAgo, FAKE, fake, setupFixtures, teardownFixtures, TODAY, type Fixtures } from "./helpers";

// The balance history tools through their real handlers, against the test database, plus every
// writer and reader of account_balances around them.

type Handler = (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
type Annotations = { readOnlyHint: boolean; destructiveHint: boolean };
type Schema = { parse: (v: unknown) => Record<string, unknown>; safeParse: (v: unknown) => { success: boolean } };
const tools = new Map<string, { schema: Schema; description: string; annotations: Annotations; handler: Handler }>();
const server = {
  registerTool: (name: string, cfg: { inputSchema: Schema; description: string; annotations: Annotations }, handler: Handler) => {
    tools.set(name, { schema: cfg.inputSchema, description: cfg.description, annotations: cfg.annotations, handler });
  },
} as unknown as McpServer;
registerReadTools(server);
registerWriteTools(server);

async function call(name: string, input: Record<string, unknown>) {
  const t = tools.get(name)!;
  const res = await t.handler(t.schema.parse(input));
  return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
}

let f: Fixtures;
let loanId: number;
let retirementId: number;
let walletId: number;
const allIds = () => [f.checkingId, f.creditId, loanId, retirementId, walletId];

const rowsOf = (accountId: number) => db.select().from(accountBalances).where(eq(accountBalances.accountId, accountId)).orderBy(accountBalances.id);
const everything = () => db.select().from(accountBalances).orderBy(accountBalances.id);
const add = async (v: Omit<typeof accountBalances.$inferInsert, "balance"> & { balance: number }) => {
  const [{ id }] = await db.insert(accountBalances).values({ ...v, balance: v.balance.toFixed(2) }).$returningId();
  return id;
};
const history = async (from: string, to: string, extra: Record<string, unknown> = {}) => (await call("get_balance_history", { from, to, ...extra })).body;
const D = daysAgo;

before(async () => {
  f = await setupFixtures();
  await db.insert(accounts).values([
    { accountNumber: "5555", label: "[e2e] Loan", accountType: "Loan" },
    { accountNumber: "6666", label: "[e2e] 401k", accountType: "Retirement" },
    { accountNumber: "7777", label: "[e2e] Wallet", accountType: "Cash" },
  ]);
  const id = async (n: string) => (await db.select().from(accounts).where(eq(accounts.accountNumber, n)))[0].id;
  [loanId, retirementId, walletId] = [await id("5555"), await id("6666"), await id("7777")];
  fake.accounts = [acct({ externalId: "acc_chk", lastFour: "1111", type: "depository" })];
  await completeEnrollment({ provider: FAKE, accessToken: "tok", enrollmentId: "enr_e2e", institutionName: "Fake Bank" });
  await db.update(syncAccounts).set({ enabled: true }).where(eq(syncAccounts.accountId, f.checkingId));
});
beforeEach(async () => {
  await db.delete(accountBalances).where(inArray(accountBalances.accountId, allIds()));
});
after(async () => {
  await teardownFixtures(f);
  await closePool();
});

const bank = async (available: number) => {
  fake.balances.set("acc_chk", { ledger: available, available });
  const s = await runSync({ trigger: "cli" });
  assert.equal(s.status, "ok", JSON.stringify(s));
};
const cashOn = async (day: string) => (await getDailyBalanceTrends(day, day))[0].cash;

describe("get_balance_history", () => {
  test("daily totals are the trends chart's, always over every account", async () => {
    await add({ accountId: f.checkingId, balance: 2000, asOf: D(20), source: "manual" });
    await add({ accountId: f.checkingId, balance: 1500, asOf: D(4), source: "sync" });
    await add({ accountId: f.creditId, balance: 300, asOf: D(9), source: "sync" });
    await add({ accountId: loanId, balance: 5000, asOf: D(30), source: "manual" });
    await add({ accountId: retirementId, balance: 10000, asOf: D(8), source: "manual" });
    const chart = await getDailyBalanceTrends(D(10), TODAY);
    const h = await history(D(10), TODAY);
    const strip = (d: Record<string, unknown>) => ({ date: d.date ?? d.label, cash: d.cash, credit: d.credit, loans: d.loans, retirement: d.retirement, assets: d.assets });
    assert.deepEqual(h.daily.map(strip), chart.map((c) => strip({ ...c })));
    assert.equal(h.daily.at(-1).netWorth, 1500 + 10000 - 300 - 5000);

    const one = await history(D(10), TODAY, { accountIds: [f.creditId] });
    assert.deepEqual(one.daily, h.daily);
    assert.deepEqual(one.accounts.map((a: { accountId: number }) => a.accountId), [f.creditId]);
    assert.ok(one.snapshots.every((s: { accountId: number }) => s.accountId === f.creditId));
  });

  test("carried-forward days name the snapshot they came from, even one before the range", async () => {
    const old = await add({ accountId: f.checkingId, balance: 700, asOf: D(40), source: "manual", note: "old" });
    const mid = await add({ accountId: f.checkingId, balance: 650, asOf: D(3), source: "sync" });
    const h = await history(D(5), D(1), { accountIds: [f.checkingId] });
    assert.deepEqual(
      h.accounts[0].days.map((d: Record<string, unknown>) => [d.balance, d.snapshotId, d.carriedForward]),
      [[700, old, true], [700, old, true], [650, mid, false], [650, mid, true], [650, mid, true]],
    );
    assert.deepEqual(h.snapshots.map((s: { snapshotId: number; isEffective: boolean }) => [s.snapshotId, s.isEffective]), [[old, true], [mid, true]]);
  });

  test("several on one day: a manual figure beats later syncs, and older rows read as unknown", async () => {
    const manual = await add({ accountId: f.checkingId, balance: 100, asOf: D(2), source: "manual", createdAt: new Date(Date.now() - 9e6) });
    const sync = await add({ accountId: f.checkingId, balance: 999, asOf: D(2), source: "sync", createdAt: new Date(Date.now() - 8e6) });
    let h = await history(D(2), D(2), { accountIds: [f.checkingId] });
    assert.equal(h.daily[0].cash, 100);
    const flags = () => Object.fromEntries(h.snapshots.map((s: { snapshotId: number; isEffective: boolean }) => [s.snapshotId, s.isEffective]));
    assert.deepEqual(flags(), { [manual]: true, [sync]: false });
    const legacy = await add({ accountId: f.checkingId, balance: 120, asOf: D(2) });
    h = await history(D(2), D(2), { accountIds: [f.checkingId] });
    assert.equal(h.daily[0].cash, 120);
    assert.equal(h.snapshots.find((s: { snapshotId: number }) => s.snapshotId === legacy).source, "unknown");
    // recordedAt is a real instant whatever time zone the database session runs in.
    const age = Date.now() - Date.parse(h.snapshots.find((s: { snapshotId: number }) => s.snapshotId === legacy).recordedAt);
    assert.ok(Math.abs(age) < 60_000, `recordedAt is off by ${age}ms`);
  });

  test("bad input is refused", async () => {
    const { schema, annotations } = tools.get("get_balance_history")!;
    assert.equal(schema.safeParse({ from: "2026-02-30", to: "2026-03-01" }).success, false);
    assert.equal(schema.safeParse({ from: "03/01/2026", to: "2026-03-01" }).success, false);
    assert.ok((await call("get_balance_history", { from: D(1), to: D(2) })).isError);
    assert.ok((await call("get_balance_history", { from: D(90), to: TODAY })).isError); // 91 days
    assert.ok(!(await call("get_balance_history", { from: D(89), to: TODAY })).isError);
    assert.ok((await call("get_balance_history", { from: D(1), to: TODAY, accountIds: [999999] })).body.known);
    assert.equal(annotations.readOnlyHint, true);
  });
});

describe("correct_balance_snapshot and void_balance_snapshot", () => {
  test("are declared as writes that need asking, and the server instructions name them", () => {
    for (const n of ["correct_balance_snapshot", "void_balance_snapshot"]) {
      const t = tools.get(n)!;
      assert.match(t.description, /Ask the user before calling/);
      assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint], [false, false]);
      assert.ok(serverInstructions().includes(n));
    }
    assert.ok(serverInstructions().includes("get_balance_history"));
  });

  test("a correction voids the old row, links a full replacement and moves the totals", async () => {
    const id = await add({ accountId: f.creditId, balance: 800, asOf: D(6), source: "sync", creditLimit: "2000.00", apr: "24.99", minPayment: "35.00" });
    const r = await call("correct_balance_snapshot", { snapshotId: id, expectedBalance: 800, newBalance: 600, reason: "transfer counted twice" });
    assert.equal(r.isError, false, JSON.stringify(r.body));
    assert.deepEqual([r.body.dailyBefore.credit, r.body.dailyAfter.credit], [800, 600]);
    assert.deepEqual([r.body.before.voided, r.body.after.voided, r.body.after.balance], [false, true, 800]);
    const [old, neu] = await rowsOf(f.creditId);
    assert.equal(old.balance, "800.00");
    assert.equal(old.voidReason, "transfer counted twice");
    assert.equal(old.replacedById, neu.id);
    assert.deepEqual([neu.balance, neu.asOf, neu.creditLimit, neu.apr, neu.minPayment, neu.source], ["600.00", D(6), "2000.00", "24.99", "35.00", "advisor"]);
    assert.equal((await getDailyBalanceTrends(TODAY, TODAY))[0].credit, 600); // later days follow
    // Voided rows show only when asked for.
    assert.deepEqual((await history(D(6), D(6))).snapshots.map((s: { snapshotId: number }) => s.snapshotId), [neu.id]);
    const all = (await history(D(6), D(6), { includeVoided: true })).snapshots;
    const voided = all.find((s: { snapshotId: number }) => s.snapshotId === id);
    assert.equal(voided.isEffective, false);
    assert.equal(voided.replacedById, neu.id);
    assert.ok(voided.voidedAt);
  });

  test("void falls back to the next-best balance and undo restores it", async () => {
    await add({ accountId: f.checkingId, balance: 500, asOf: D(10), source: "manual" });
    const bad = await add({ accountId: f.checkingId, balance: 5000, asOf: D(5), source: "sync" });
    let r = await call("void_balance_snapshot", { snapshotId: bad, expectedBalance: 5000, reason: "duplicate" });
    assert.deepEqual([r.body.dailyBefore.cash, r.body.dailyAfter.cash], [5000, 500]);
    r = await call("void_balance_snapshot", { snapshotId: bad, expectedBalance: 5000, reason: "was right", undo: true });
    assert.deepEqual([r.body.dailyBefore.cash, r.body.dailyAfter.cash], [500, 5000]);
    const row = (await rowsOf(f.checkingId)).find((x) => x.id === bad)!;
    assert.deepEqual([row.voidedAt, row.voidReason, row.replacedById, row.balance], [null, null, null, "5000.00"]);
  });

  test("a stale expectedBalance, a voided row or an unknown id is refused and changes nothing", async () => {
    const id = await add({ accountId: f.checkingId, balance: 500, asOf: D(5), source: "sync" });
    const untouched = async (tool: string, input: Record<string, unknown>) => {
      const was = await everything();
      const r = await call(tool, input);
      assert.equal(r.isError, true, tool);
      assert.ok(r.body.error);
      assert.deepEqual(await everything(), was);
      return r.body;
    };
    const stale = await untouched("correct_balance_snapshot", { snapshotId: id, expectedBalance: 499.99, newBalance: 1, reason: "x" });
    assert.equal(stale.currentBalance, 500);
    await untouched("void_balance_snapshot", { snapshotId: id, expectedBalance: 1, reason: "x" });
    await untouched("void_balance_snapshot", { snapshotId: id, expectedBalance: 500, reason: "x", undo: true }); // not voided
    await untouched("void_balance_snapshot", { snapshotId: 99999999, expectedBalance: 1, reason: "x" });
    await call("void_balance_snapshot", { snapshotId: id, expectedBalance: 500, reason: "x" });
    await untouched("void_balance_snapshot", { snapshotId: id, expectedBalance: 500, reason: "x" });
    await untouched("correct_balance_snapshot", { snapshotId: id, expectedBalance: 500, newBalance: 1, reason: "x" });
    await untouched("void_balance_snapshot", { snapshotId: id, expectedBalance: 7, reason: "x", undo: true });
  });

  test("two corrections at once: one wins, the other is refused", async () => {
    const id = await add({ accountId: f.checkingId, balance: 500, asOf: D(5), source: "sync" });
    const rs = await Promise.all([1, 2].map((n) => call("correct_balance_snapshot", { snapshotId: id, expectedBalance: 500, newBalance: n, reason: "race" })));
    assert.equal(rs.filter((r) => r.isError).length, 1);
    assert.equal((await rowsOf(f.checkingId)).filter((r) => !r.voidedAt).length, 1);
  });

  test("undo of a corrected row is refused until every later replacement is voided", async () => {
    const a = await add({ accountId: f.checkingId, balance: 500, asOf: D(5), source: "sync" });
    const b = (await call("correct_balance_snapshot", { snapshotId: a, expectedBalance: 500, newBalance: 400, reason: "1" })).body.replacement.snapshotId;
    const c = (await call("correct_balance_snapshot", { snapshotId: b, expectedBalance: 400, newBalance: 300, reason: "2" })).body.replacement.snapshotId;
    const undoA = () => call("void_balance_snapshot", { snapshotId: a, expectedBalance: 500, reason: "undo", undo: true });
    assert.equal((await undoA()).body.replacedById, c);
    await call("void_balance_snapshot", { snapshotId: c, expectedBalance: 300, reason: "wrong" });
    assert.equal((await undoA()).isError, false);
    assert.equal(await cashOn(D(5)), 500);
  });
});

describe("sync and imports around corrections", () => {
  test("a repeat sync writes nothing new; a changed one supersedes and keeps the old figure", async () => {
    await bank(500);
    await bank(500);
    assert.equal((await rowsOf(f.checkingId)).length, 1);
    await bank(450);
    const [old, now] = await rowsOf(f.checkingId);
    assert.deepEqual([old.balance, old.replacedById, now.balance, now.voidedAt], ["500.00", now.id, "450.00", null]);
    assert.equal(await cashOn(TODAY), 450);
  });

  test("sync after a correction doesn't override it", async () => {
    await bank(500);
    const [s] = await rowsOf(f.checkingId);
    await call("correct_balance_snapshot", { snapshotId: s.id, expectedBalance: 500, newBalance: 400, reason: "fix" });
    const was = await everything();
    await bank(510);
    assert.deepEqual(await everything(), was);
    assert.equal(await cashOn(TODAY), 400);
  });

  test("sync after a void neither recreates nor restores it, however it was voided", async () => {
    await add({ accountId: f.checkingId, balance: 50, asOf: D(1), source: "manual" });
    await bank(500);
    await bank(505); // the voided row below has a superseded predecessor
    const live = (await rowsOf(f.checkingId)).find((r) => r.asOf === TODAY && !r.voidedAt)!;
    await call("void_balance_snapshot", { snapshotId: live.id, expectedBalance: 505, reason: "bad reading" });
    await bank(505);
    await bank(506);
    assert.equal(await cashOn(TODAY), 50);
    // Undo lets sync carry on.
    await call("void_balance_snapshot", { snapshotId: live.id, expectedBalance: 505, reason: "fine", undo: true });
    await bank(507);
    assert.equal(await cashOn(TODAY), 507);
    // The app's delete button behaves the same.
    await deleteAccountBalance((await rowsOf(f.checkingId)).find((r) => r.asOf === TODAY && !r.voidedAt)!.id);
    await bank(508);
    assert.equal(await cashOn(TODAY), 50);
  });

  test("sync leaves a same-day hand-entered or record_account_balance figure in force and unedited", async () => {
    await addAccountBalance(f.checkingId, 100, TODAY, "counted");
    await bank(999);
    assert.equal(await cashOn(TODAY), 100);
    const r = await call("record_account_balance", { accountId: f.checkingId, balance: 120 });
    assert.equal(r.body.balance, 120);
    await bank(998);
    assert.equal(await cashOn(TODAY), 120);
    const [manual] = await rowsOf(f.checkingId);
    assert.deepEqual([manual.balance, manual.source, manual.note], ["100.00", "manual", "counted"]);
  });

  test("a transaction's balance adjustment holds until the next sync", async () => {
    await bank(500);
    await createTransaction(null, { txnDate: TODAY, description: "E2E TRANSFER", amount: 100, direction: "Debit", accountNumber: "1111", adjustBalance: true }, "/transactions");
    assert.equal(await cashOn(TODAY), 400);
    await db.update(accountBalances).set({ createdAt: new Date(Date.now() - 6e5) }).where(eq(accountBalances.accountId, f.checkingId));
    await bank(410); // the bank's own figure already includes it
    assert.equal(await cashOn(TODAY), 410);
  });

  test("re-importing a CSV or statement doesn't bring a voided or corrected balance back", async () => {
    const csv = () => commitImport("a.csv", [], [{ accountNumber: "1111", asOf: D(7), balance: 77 }]);
    const pdf = (balance: number) =>
      commitPdfStatements([{ filename: "a.pdf", accountNumber: "2222", institution: "Fake Bank", accountType: "Credit", rows: [], balances: [{ kind: "closing", asOf: D(8), balance, creditLimit: null, note: "close", minPayment: 25 }] }]);
    await csv();
    await pdf(200);
    await pdf(210); // a refresh supersedes
    const card = await rowsOf(f.creditId);
    assert.deepEqual(card.map((r) => [r.balance, !!r.voidedAt]), [["200.00", true], ["210.00", false]]);
    const [c] = await rowsOf(f.checkingId);
    assert.equal(c.source, "csv");
    await call("void_balance_snapshot", { snapshotId: c.id, expectedBalance: 77, reason: "x" });
    await call("correct_balance_snapshot", { snapshotId: card[1].id, expectedBalance: 210, newBalance: 190, reason: "x" });
    const was = await everything();
    await csv();
    await pdf(220);
    assert.deepEqual(await everything(), was);
    // Spending pace still sees a statement for that date, at the corrected figure.
    const { statementRows } = await paceLedger(D(30), TODAY);
    assert.deepEqual(statementRows.filter((r) => r.accountId === f.creditId).map((r) => r.balance), ["190.00"]);
  });
});

describe("voided rows are ignored everywhere balances are read", () => {
  test("every reader returns the same with a voided row as with no row at all", async () => {
    await ensureDataPeriods();
    const label = TODAY.slice(0, 7);
    const read = async () =>
      JSON.parse(
        JSON.stringify({
          all: await getAccountBalances(),
          one: await getBalancesForAccount(f.checkingId),
          cash: await getCashOnHand(),
          rolled: await getRolledCashOnHand(TODAY),
          liabilities: await getLiabilityAccounts(),
          debts: await getDebtInputs(),
          starts: [...(await getLiabilityStartBalances(D(1), TODAY))],
          ledger: await getLiabilityLedger(),
          months: await getBalanceTrends(),
          accountMonths: await getAccountBalanceTrends([label]),
          daily: await getDailyBalanceTrends(D(5), TODAY),
          retirement: await getRetirementAccounts(),
          held: [...(await getCashHeldByPeriod())],
          projectionCash: await getDailyCashOnHand(label),
          coverage: (await getDataCoverageCounts()).balances,
          pace: (await paceLedger(D(30), TODAY)).statementRows,
          history: await history(D(5), TODAY),
        }),
      );
    for (const accountId of allIds()) await add({ accountId, balance: 1000, asOf: D(3), source: "statement", apr: "10.00", minPayment: "20.00", creditLimit: "3000.00" });
    const clean = await read();
    const bad: number[] = [];
    for (const accountId of allIds()) {
      for (const [asOf, source] of [[TODAY, "manual"], [D(3), "advisor"], [D(2), "statement"], [D(400), "sync"]] as const)
        bad.push(await add({ accountId, balance: 7777, asOf, source, apr: "99.00", minPayment: "999.00", creditLimit: "9.00" }));
    }
    const dirty = await read();
    for (const k of Object.keys(clean)) assert.notDeepEqual(dirty[k], clean[k], `${k} doesn't react to a live row, so this test proves nothing about it`);
    for (const id of bad) await call("void_balance_snapshot", { snapshotId: id, expectedBalance: 7777, reason: "x" });
    const after = await read();
    for (const k of Object.keys(clean)) assert.deepEqual(after[k], clean[k], k);
    assert.equal((await db.select().from(accountBalances).where(and(inArray(accountBalances.id, bad), isNull(accountBalances.voidedAt)))).length, 0);
    assert.equal((await db.select().from(accountBalances).where(inArray(accountBalances.id, bad))).length, bad.length);
  });

  test("the budget's debt target and balance adjustments skip voided rows too", async () => {
    await add({ accountId: f.creditId, balance: 300, asOf: D(3), source: "manual", minPayment: "20.00" });
    const bad = await add({ accountId: f.creditId, balance: 7777, asOf: D(1), source: "manual", minPayment: "999.00" });
    await call("void_balance_snapshot", { snapshotId: bad, expectedBalance: 7777, reason: "x" });
    const [{ id: periodId }] = await db.insert(periods).values({ year: 2035, month: 4, label: "2035-04" }).$returningId();
    const [{ id: budgetId }] = await db.insert(budgets).values({ periodId, plannedIncome: "5000.00" }).$returningId();
    try {
      await db.insert(budgetLines).values({ budgetId, kind: "debt", label: "[e2e] Card", planned: "0.00", accountId: f.creditId, isTarget: true });
      const r = await rebalanceBudget(budgetId);
      assert.equal(r.ok, true, JSON.stringify(r));
      const [line] = await db.select().from(budgetLines).where(eq(budgetLines.budgetId, budgetId));
      assert.equal(line.planned, "300.00"); // capped at the live balance, not the voided one
    } finally {
      await db.delete(budgetLines).where(eq(budgetLines.budgetId, budgetId));
      await db.delete(budgets).where(eq(budgets.id, budgetId));
      await db.delete(periods).where(eq(periods.id, periodId));
    }
    await createTransaction(null, { txnDate: TODAY, description: "E2E CHARGE", amount: 25, direction: "Debit", accountNumber: "2222", adjustBalance: true }, "/transactions");
    assert.equal((await getDailyBalanceTrends(TODAY, TODAY))[0].credit, 325);
  });
});
