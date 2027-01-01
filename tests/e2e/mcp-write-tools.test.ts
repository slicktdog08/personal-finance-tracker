import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, like } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/server";
import { db } from "@/server/db";
import { accountBalances, accounts, billInstances, categories, periods, transactions } from "@/server/db/schema";
import { createTransaction } from "@/server/actions/transactions";
import { registerWriteTools } from "@/server/mcp/tools-write";
import { assertLocalDatabase, closePool } from "./helpers";

// The MCP write tools that edit transactions and add/edit debt accounts, driven through
// their real handlers (input parsing aside) against the test database.

type Handler = (input: Record<string, unknown>) => Promise<{ isError?: boolean; content: { text: string }[] }>;
const tools = new Map<string, { schema: { parse: (v: unknown) => Record<string, unknown> }; handler: Handler }>();
registerWriteTools({
  registerTool: (name: string, cfg: { inputSchema: { parse: (v: unknown) => Record<string, unknown> } }, handler: Handler) => {
    tools.set(name, { schema: cfg.inputSchema, handler });
  },
} as unknown as McpServer);

async function call(name: string, input: Record<string, unknown>) {
  const t = tools.get(name);
  assert.ok(t, `tool ${name} is registered`);
  const res = await t.handler(t.schema.parse(input));
  return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
}

const DEBT = "[e2e] MCP Card";
const CATEGORY = "[e2e] MCP Dining";
const Y = 2034;
const M = 3;

async function cleanup() {
  const rows = await db.select({ id: accounts.id }).from(accounts).where(like(accounts.label, "[e2e] MCP%"));
  for (const r of rows) {
    await db.delete(accountBalances).where(eq(accountBalances.accountId, r.id));
    await db.delete(accounts).where(eq(accounts.id, r.id));
  }
  const [p] = await db.select({ id: periods.id }).from(periods).where(and(eq(periods.year, Y), eq(periods.month, M)));
  if (p) {
    await db.delete(transactions).where(eq(transactions.periodId, p.id));
    await db.delete(billInstances).where(eq(billInstances.periodId, p.id));
    await db.delete(periods).where(eq(periods.id, p.id));
  }
  await db.delete(categories).where(eq(categories.name, CATEGORY));
}

before(async () => {
  assertLocalDatabase();
  await cleanup();
  await db.insert(categories).values({ name: CATEGORY });
});
after(async () => {
  await cleanup();
  await closePool();
});

describe("update_transaction", () => {
  test("adds, changes and clears a note without touching anything else", async () => {
    const created = await createTransaction(
      null,
      { txnDate: `${Y}-0${M}-05`, description: "E2E-MCP COFFEE", amount: 4.5, direction: "Debit", category: CATEGORY },
      "/transactions",
    );
    const id = created.transactionId!;

    let r = await call("update_transaction", { transactionId: id, notes: "with a friend" });
    assert.equal(r.isError, false);
    assert.equal(r.body.before.notes, null);
    assert.equal(r.body.after.notes, "with a friend");

    r = await call("update_transaction", { transactionId: id, notes: "work meeting" });
    assert.equal(r.body.after.notes, "work meeting");

    // A core-field edit keeps the note (updateTransaction would clear an omitted one).
    r = await call("update_transaction", { transactionId: id, amount: 5.25, description: "E2E-MCP COFFEE SHOP" });
    assert.equal(r.isError, false);
    assert.equal(r.body.after.amount, 5.25);
    assert.equal(r.body.after.description, "E2E-MCP COFFEE SHOP");
    assert.equal(r.body.after.notes, "work meeting");
    const [row] = await db.select().from(transactions).where(eq(transactions.id, id));
    assert.equal(row.category, CATEGORY);

    r = await call("update_transaction", { transactionId: id, notes: null });
    assert.equal(r.body.after.notes, null);
  });

  test("refuses an empty patch and an unknown id", async () => {
    assert.equal((await call("update_transaction", { transactionId: 999999999, notes: "x" })).isError, true);
    const created = await createTransaction(
      null,
      { txnDate: `${Y}-0${M}-06`, description: "E2E-MCP EMPTY PATCH", amount: 1, direction: "Debit" },
      "/transactions",
    );
    assert.equal((await call("update_transaction", { transactionId: created.transactionId! })).isError, true);
  });
});

describe("create_debt_account / update_account", () => {
  test("creates a card with its opening balance, then edits and archives it", async () => {
    const r = await call("create_debt_account", {
      name: DEBT,
      type: "Credit",
      institution: "Bank A",
      balance: 1200,
      asOf: `${Y}-0${M}-01`,
      apr: 24.99,
      minPayment: 35,
      creditLimit: 5000,
    });
    assert.equal(r.isError, false, JSON.stringify(r.body));
    const id = r.body.accountId as number;
    const [acct] = await db.select().from(accounts).where(eq(accounts.id, id));
    assert.equal(acct.label, DEBT);
    assert.equal(acct.accountType, "Credit");
    assert.equal(acct.institution, "Bank A");
    const [bal] = await db.select().from(accountBalances).where(eq(accountBalances.accountId, id));
    assert.equal(Number(bal.balance), 1200);
    assert.equal(Number(bal.apr), 24.99);
    assert.equal(Number(bal.minPayment), 35);
    assert.equal(Number(bal.creditLimit), 5000);

    // Same name again is refused rather than creating a twin.
    assert.equal((await call("create_debt_account", { name: DEBT.toUpperCase(), type: "Loan" })).isError, true);

    const u = await call("update_account", { accountId: id, notes: "0% promo ends in June", active: false });
    assert.equal(u.isError, false);
    assert.equal(u.body.before.active, true);
    assert.equal(u.body.after.active, false);
    assert.equal(u.body.after.notes, "0% promo ends in June");
    assert.equal(u.body.after.institution, "Bank A");
  });

  test("APR without a balance is refused before anything is created", async () => {
    const r = await call("create_debt_account", { name: "[e2e] MCP Loan", type: "Loan", apr: 6 });
    assert.equal(r.isError, true);
    const rows = await db.select().from(accounts).where(eq(accounts.label, "[e2e] MCP Loan"));
    assert.equal(rows.length, 0);
  });
});

describe("set_bill_amount", () => {
  test("changes only the chosen instance's amount", async () => {
    const label = `${Y}-0${M}`;
    const [found] = await db.select({ id: periods.id }).from(periods).where(and(eq(periods.year, Y), eq(periods.month, M)));
    const periodId = found?.id ?? (await db.insert(periods).values({ year: Y, month: M, label }).$returningId())[0].id;
    const [{ id }] = await db.insert(billInstances).values({ periodId, name: "[e2e] MCP Bill", amount: "100.00", status: "Unpaid", dueDay: 5 }).$returningId();
    const [{ id: otherId }] = await db.insert(billInstances).values({ periodId, name: "[e2e] MCP Other Bill", amount: "50.00", status: "Unpaid" }).$returningId();

    const r = await call("set_bill_amount", { instanceId: id, amount: 120.55 });
    assert.equal(r.isError, false);
    assert.equal(r.body.before.amount, 100);
    assert.equal(r.body.after.amount, 120.55);
    assert.equal(r.body.after.period, label);

    const [row] = await db.select().from(billInstances).where(eq(billInstances.id, id));
    assert.equal(row.amount, "120.55");
    assert.equal(row.status, "Unpaid");
    assert.equal(row.dueDay, 5);
    const [other] = await db.select().from(billInstances).where(eq(billInstances.id, otherId));
    assert.equal(other.amount, "50.00");
  });

  test("refuses an unknown id and invalid amounts", async () => {
    assert.equal((await call("set_bill_amount", { instanceId: 999999999, amount: 10 })).isError, true);
    await assert.rejects(call("set_bill_amount", { instanceId: 1, amount: -1 }));
    await assert.rejects(call("set_bill_amount", { instanceId: 1, amount: 1.234 }));
  });
});
