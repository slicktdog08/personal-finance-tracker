import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { liquidTotal, type LiquidAccountInput } from "@/server/lib/liquid";

const acct = (id: number, accountType: string | null, balance: number | null): LiquidAccountInput => ({
  id,
  name: `Account ${id}`,
  accountType,
  balance,
  asOf: balance == null ? null : "2026-01-15",
});

describe("liquidTotal", () => {
  test("adds brokerage and crypto to cash, largest first", () => {
    const l = liquidTotal(2000, [acct(1, "Investment", 300), acct(2, "Investment", 700)]);
    assert.equal(l.cash, 2000);
    assert.equal(l.investments, 1000);
    assert.equal(l.total, 3000);
    assert.deepEqual(l.accounts.map((a) => a.id), [2, 1]);
  });

  test("leaves retirement and every other account type out", () => {
    const l = liquidTotal(500, [acct(1, "Retirement", 9000), acct(2, "Savings", 400), acct(3, "Loan", 800), acct(4, null, 50)]);
    assert.equal(l.total, 500);
    assert.deepEqual(l.accounts, []);
  });

  test("an account with no recorded balance, or an empty one, adds nothing", () => {
    const l = liquidTotal(100, [acct(1, "Investment", null), acct(2, "Investment", 0)]);
    assert.equal(l.total, 100);
    assert.deepEqual(l.accounts, []);
  });

  test("overdrawn cash reduces the total, and cents don't drift", () => {
    assert.equal(liquidTotal(-25, [acct(1, "Investment", 100)]).total, 75);
    assert.equal(liquidTotal(0.1, [acct(1, "Investment", 0.2)]).total, 0.3);
  });
});
