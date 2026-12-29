import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cardRebalance, cardRebalanceFrom, rebalancePlans, type CardRebalanceInput } from "@/server/lib/card-rebalance";

const card = (over: Partial<CardRebalanceInput>): CardRebalanceInput => ({
  accountId: 1,
  label: "Visa",
  start: 1000,
  startAsOf: "2026-09-30",
  balance: 1000,
  nowAsOf: "2026-10-10",
  pending: 0,
  ...over,
});

describe("cardRebalance", () => {
  test("the growth over the starting balance is owed", () => {
    const r = cardRebalance([card({ balance: 1250 })]);
    assert.equal(r.owe, 250);
    assert.equal(r.rows[0].change, 250);
  });

  test("at or under the starting balance owes nothing", () => {
    const r = cardRebalance([card({ balance: 1000 }), card({ accountId: 2, balance: 700 })]);
    assert.equal(r.owe, 0);
    assert.deepEqual(r.rows.map((x) => x.owe), [0, 0]);
    assert.equal(r.rows.find((x) => x.accountId === 2)!.change, -300);
  });

  test("cards without both balances are listed as missing; rows sort by what's owed", () => {
    const r = cardRebalance([
      card({ accountId: 1, label: "A", balance: 1010 }),
      card({ accountId: 2, label: "B", start: null }),
      card({ accountId: 3, label: "C", balance: 1500 }),
    ]);
    assert.deepEqual(r.rows.map((x) => x.label), ["C", "A"]);
    assert.deepEqual(r.missing, ["B"]);
    assert.equal(r.owe, 510);
  });

  test("pending charges count toward today; pending credits come off", () => {
    // Posted balance hasn't moved, but $180 is pending — the card is really $180 over.
    const r = cardRebalance([card({ balance: 1000, pending: 180 })]);
    assert.equal(r.rows[0].now, 1180);
    assert.equal(r.owe, 180);
    // A pending payment nets against pending charges.
    const r2 = cardRebalance([card({ balance: 1100, pending: -50 })]);
    assert.equal(r2.rows[0].now, 1050);
    assert.equal(r2.owe, 50);
  });

  test("cents don't drift", () => {
    const r = cardRebalance([card({ start: 0.1, balance: 0.3 }), card({ accountId: 2, start: 0.2, balance: 0.3 })]);
    assert.equal(r.owe, 0.3);
  });

  test("cardRebalanceFrom nets pending per card and skips loans and inactive cards", () => {
    const acct = (id: number, over: object = {}) => ({
      id,
      label: `Card ${id}`,
      institution: null,
      accountNumber: "0000" + id,
      accountType: "Credit",
      active: true,
      balance: "1000.00",
      asOf: "2026-10-10",
      ...over,
    });
    const start = new Map([
      [1, { balance: 900, asOf: "2026-09-30" }],
      [2, { balance: 1000, asOf: "2026-09-30" }],
      [3, { balance: 500, asOf: "2026-09-30" }],
      [4, { balance: 500, asOf: "2026-09-30" }],
    ]);
    const r = cardRebalanceFrom(
      [acct(1), acct(2), acct(3, { accountType: "Loan" }), acct(4, { active: false })],
      start,
      [
        { accountId: 1, amount: "40.10", direction: "Debit" },
        { accountId: 1, amount: "10.00", direction: "Credit" },
        { accountId: 2, amount: "25.00", direction: "Debit" },
        { accountId: 99, amount: "500.00", direction: "Debit" }, // checking, not a card
        { accountId: null, amount: "5.00", direction: "Debit" },
      ],
    );
    assert.deepEqual(r.rows.map((x) => [x.accountId, x.pending, x.now, x.owe]), [
      [1, 30.1, 1030.1, 130.1],
      [2, 25, 1025, 25],
    ]);
    assert.equal(r.owe, 155.1);
  });

  test("a payment pending on checking, linked to the card's bill, comes off the card", () => {
    const acct = (id: number, billId: number | null) => ({
      id,
      label: `Card ${id}`,
      institution: null,
      accountNumber: "0000" + id,
      accountType: "Credit",
      active: true,
      balance: "1500.00",
      asOf: "2026-10-10",
      billId,
    });
    const start = new Map([
      [1, { balance: 1000, asOf: "2026-09-30" }],
      [2, { balance: 1000, asOf: "2026-09-30" }],
    ]);
    const r = cardRebalanceFrom(
      [acct(1, 11), acct(2, 12)],
      start,
      [
        // $400 from checking (account 99) toward card 1's bill, not on the card yet.
        { id: 501, accountId: 99, amount: "400.00", direction: "Debit", billId: 11 },
        // Card 2's payment already shows pending on the card itself (its transfer twin): counted once.
        { id: 502, accountId: 99, amount: "200.00", direction: "Debit", billId: 12, transferPartnerId: 503 },
        { id: 503, accountId: 2, amount: "200.00", direction: "Credit", transferPartnerId: 502 },
        // A pending charge linked to a card's bill on the card itself is a charge, not a payment.
        { id: 504, accountId: 1, amount: "10.00", direction: "Debit", billId: 11 },
      ],
    );
    const byId = new Map(r.rows.map((x) => [x.accountId, x]));
    assert.equal(byId.get(1)!.pendingPayments, 400);
    assert.equal(byId.get(1)!.now, 1110);
    assert.equal(byId.get(1)!.owe, 110);
    assert.equal(byId.get(2)!.pendingPayments, 0);
    assert.equal(byId.get(2)!.now, 1300);
  });

  test("a pending payoff counts toward the plan without inflating what's owed", () => {
    // Start 3000, charged 100 since; the 2000 payoff is pending on checking. Paid (2000) reaches the
    // plan, so the target is 1000 — and today is 3100 − 2000 = 1100, so only the new 100 is owed.
    const r = cardRebalance([
      card({ start: 3000, balance: 3100, pendingPayments: 2000, plan: { planned: 2000, apr: null, paid: 2000 } }),
    ]);
    assert.equal(r.rows[0].planPaid, true);
    assert.equal(r.rows[0].now, 1100);
    assert.equal(r.owe, 100);
  });

  describe("with the month's payoff plan", () => {
    const plan = { planned: 2000, apr: null, paid: 0 };

    test("payoff not made yet: growth over the starting balance, the payoff left out", () => {
      const r = cardRebalance([card({ balance: 1250, plan })]);
      assert.equal(r.rows[0].planPaid, false);
      assert.equal(r.rows[0].target, 1000);
      assert.equal(r.owe, 250);
    });

    test("rebalance payments short of the plan don't count as the payoff", () => {
      // Charged 300, paid 300 back: still at start, nothing owed — the payoff is still to come.
      const r = cardRebalance([card({ start: 3000, balance: 3000, plan: { ...plan, paid: 300 } })]);
      assert.equal(r.rows[0].planPaid, false);
      assert.equal(r.owe, 0);
    });

    test("payoff made: charges after it are owed instead of hidden under it", () => {
      // Start 3000, paid the 2000 payoff, then charged 400 → 1400 vs. the plan's 1000.
      const r = cardRebalance([card({ start: 3000, balance: 1400, plan: { ...plan, paid: 2000 } })]);
      assert.equal(r.rows[0].planPaid, true);
      assert.equal(r.rows[0].target, 1000);
      assert.equal(r.rows[0].change, -1600);
      assert.equal(r.owe, 400);
    });

    test("payoff made: the plan's balance includes a month's interest", () => {
      // 3000 × 24% / 12 = 60 → target 3000 + 60 − 2000 = 1060.
      const r = cardRebalance([card({ start: 3000, balance: 1100, plan: { planned: 2000, apr: 24, paid: 2000 } })]);
      assert.equal(r.rows[0].target, 1060);
      assert.equal(r.owe, 40);
    });

    test("payoff made and nothing charged since: not over", () => {
      const r = cardRebalance([card({ start: 3000, balance: 950, plan: { ...plan, paid: 2050 } })]);
      assert.equal(r.owe, 0);
    });
  });

  describe("credit balances", () => {
    test("a credit absorbs new charges before anything is owed", () => {
      // Started the month 50 in credit, charged 30: still 20 in credit.
      const r = cardRebalance([card({ start: -50, balance: -20 })]);
      assert.equal(r.rows[0].target, 0);
      assert.equal(r.rows[0].now, -20);
      assert.equal(r.owe, 0);
    });

    test("charges past the credit are owed from zero", () => {
      const r = cardRebalance([card({ start: -50, balance: 30 })]);
      assert.equal(r.owe, 30);
    });

    test("a payoff bigger than the balance leaves a target of 0, not a credit", () => {
      // 1000 owed, 1100 planned: the plan's balance is 0, and the extra 100 is a credit.
      const r = cardRebalance([card({ start: 1000, balance: 0, pending: 80, plan: { planned: 1100, apr: null, paid: 1100 } })]);
      assert.equal(r.rows[0].expected, 0);
      assert.equal(r.rows[0].target, 0);
      assert.equal(r.owe, 80);
    });

    test("a bank balance of 0 gives way to the ledger's credit", () => {
      // Start 1000 + 400 charged − 1500 paid = 100 in credit; 80 pending still fits in it.
      const r = cardRebalance([card({ start: 1000, balance: 0, postedSince: -1100, pending: 80, plan: { planned: 1100, apr: null, paid: 1500 } })]);
      assert.equal(r.rows[0].balance, -100);
      assert.equal(r.rows[0].bankBalance, 0);
      assert.equal(r.rows[0].now, -20);
      assert.equal(r.owe, 0);
    });

    test("a non-zero bank balance is trusted over the ledger", () => {
      const r = cardRebalance([card({ balance: 1100, postedSince: -100 })]);
      assert.equal(r.rows[0].balance, 1100);
      assert.equal(r.rows[0].bankBalance, null);
      assert.equal(r.owe, 100);
    });

    test("a bank balance of 0 with a ledger that isn't in credit stays 0", () => {
      const r = cardRebalance([card({ start: 1000, balance: 0, postedSince: -1000, pending: 25 })]);
      assert.equal(r.rows[0].balance, 0);
      assert.equal(r.rows[0].bankBalance, null);
    });
  });
});

describe("cardRebalance — the plan is 'paid' by payoff, not by gross payments", () => {
  // Card started the month at $1,000 with a $500 payoff planned.
  const plan = { planned: 500, apr: null as number | null };

  test("paying back exactly what was charged does not flip the card to its post-payoff target", () => {
    // Charged $600, paid $600: balance back at $1,000. Gross payments (600) reach the plan (500),
    // but none of it was payoff.
    const r = cardRebalance([card({ start: 1000, balance: 1000, plan: { ...plan, paid: 600, payoff: 0 } })]);
    assert.equal(r.rows[0].planPaid, false);
    assert.equal(r.rows[0].target, 1000);
    assert.equal(r.owe, 0);
  });

  test("once the payoff itself reaches the plan, later charges show against the plan's balance", () => {
    // Paid $500 of payoff (balance 500), then charged $80.
    const r = cardRebalance([card({ start: 1000, balance: 580, plan: { ...plan, paid: 500, payoff: 500 } })]);
    assert.equal(r.rows[0].planPaid, true);
    assert.equal(r.rows[0].target, 500);
    assert.equal(r.owe, 80);
  });

  test("with no payoff figure the gross payments still decide, as before", () => {
    const r = cardRebalance([card({ start: 1000, balance: 500, plan: { ...plan, paid: 500 } })]);
    assert.equal(r.rows[0].planPaid, true);
  });

  test("rebalancePlans carries a debt line's actual through as the payoff", () => {
    const r = cardRebalanceFrom(
      [{ id: 1, label: "Card A", institution: null, accountNumber: "0001", accountType: "Credit", active: true, balance: 1000, asOf: "2026-10-10" }],
      new Map([[1, { balance: 1000, asOf: "2026-09-30" }]]),
      [],
      rebalancePlans([{ kind: "debt", accountId: 1, planned: 500, paid: 600, actual: 0, apr: null }]),
    );
    assert.equal(r.rows[0].planPaid, false);
    assert.equal(r.owe, 0);
  });
});
