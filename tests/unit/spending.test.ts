import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { NON_SPENDING_CATEGORIES } from "@/constants/enums";
import { debtRepaymentSummary, flowFromCategoryNets, isNonSpendingCategory, shapeCategorySpend } from "@/server/lib/spending";
import { buildSnowballPlan } from "@/server/lib/budget";

// Per-category nets are debits − credits. The SQL already leaves non-spending categories out;
// these tests feed them in anyway to prove the pure rule drops them on its own.
const nets = (o: Record<string, number>, uncategorized?: number) => {
  const m = new Map<string | null, number>(Object.entries(o));
  if (uncategorized != null) m.set(null, uncategorized);
  return m;
};

describe("isNonSpendingCategory", () => {
  test("money that only moves is not spending; everything else, including uncategorized, is", () => {
    for (const c of NON_SPENDING_CATEGORIES) assert.equal(isNonSpendingCategory(c), true, c);
    for (const c of ["Transfer", "Debt Repayment", "Investing", "Savings"]) assert.equal(isNonSpendingCategory(c), true, c);
    for (const c of ["Groceries", "Interest", "Fees", "Cash", "Deposit", null, undefined]) assert.equal(isNonSpendingCategory(c), false, String(c));
  });
});

describe("shapeCategorySpend", () => {
  test("a card payment is not a spending category, however large", () => {
    // $400 of groceries on Card A, then $1,000 from checking to Card A.
    const rows = shapeCategorySpend(nets({ Groceries: 400, "Debt Repayment": 1000, Transfer: 250 }), 0);
    assert.deepEqual(rows, [{ category: "Groceries", total: "400.00" }]);
  });

  test("categories that net to zero or below drop out; the rest sort largest first", () => {
    const rows = shapeCategorySpend(nets({ Dining: 80, Rent: 1200, Deposit: -3000, Refunded: 0 }, 15), 0);
    assert.deepEqual(rows.map((r) => r.category), ["Rent", "Dining", null]);
  });

  test("cash still in your pocket comes off the Cash slice, never below zero", () => {
    assert.deepEqual(shapeCategorySpend(nets({ Cash: 300, Gas: 50 }), 120), [
      { category: "Cash", total: "180.00" },
      { category: "Gas", total: "50.00" },
    ]);
    assert.deepEqual(shapeCategorySpend(nets({ Cash: 300 }), 500), []);
  });

  test("spending down last month's pocket cash creates a Cash slice with no withdrawal behind it", () => {
    assert.deepEqual(shapeCategorySpend(nets({ Gas: 50 }), -40), [
      { category: "Gas", total: "50.00" },
      { category: "Cash", total: "40.00" },
    ]);
  });
});

describe("flowFromCategoryNets", () => {
  test("outgoing is the sum of the category chart; debt payments and transfers are in neither side", () => {
    const m = nets({ Deposit: -4000, Groceries: 400, Rent: 1200, "Debt Repayment": 2500, Transfer: 900, Investing: 300, Savings: 200 });
    const flow = flowFromCategoryNets(m, 0);
    assert.deepEqual(flow, { income: 4000, outgoing: 1600 });
    const chart = shapeCategorySpend(m, 0).reduce((s, r) => s + Number(r.total), 0);
    assert.equal(flow.outgoing, chart);
  });

  test("a refund lowers its category instead of counting as income", () => {
    // $100 jacket bought and returned, plus $60 of other shopping: Shopping nets to 60.
    const flow = flowFromCategoryNets(nets({ Deposit: -2000, Shopping: 60 }), 0);
    assert.deepEqual(flow, { income: 2000, outgoing: 60 });
  });

  test("money lent and repaid in the same category nets; only the unpaid part is spending", () => {
    // Lent $550, got $500 back.
    assert.deepEqual(flowFromCategoryNets(nets({ Lending: 50 }), 0), { income: 0, outgoing: 50 });
    // Repaid more than was lent this month: the surplus is money in.
    assert.deepEqual(flowFromCategoryNets(nets({ Lending: -120 }), 0), { income: 120, outgoing: 0 });
  });

  test("income − outgoing is the net of every counted row, to the cent", () => {
    const m = nets({ Deposit: -3210.55, Groceries: 412.37, Interest: 18.02, Fees: 3 }, 9.99);
    const { income, outgoing } = flowFromCategoryNets(m, 0);
    const direct = -[...m.values()].reduce((s, v) => s + v, 0);
    assert.equal(Math.round((income - outgoing) * 100), Math.round(direct * 100));
  });

  test("pocket cash moves outgoing by exactly what it moves the Cash slice", () => {
    assert.deepEqual(flowFromCategoryNets(nets({ Deposit: -1000, Cash: 300 }), 100), { income: 1000, outgoing: 200 });
  });
});

describe("debtRepaymentSummary", () => {
  test("splits payments into covering this month's charges and paying down earlier balances", () => {
    assert.deepEqual(debtRepaymentSummary(1000, 400), { paid: 1000, coveredCharges: 400, paydown: 600 });
  });
  test("covered charges can't exceed what was paid, and nothing goes negative", () => {
    assert.deepEqual(debtRepaymentSummary(300, 800), { paid: 300, coveredCharges: 300, paydown: 0 });
    assert.deepEqual(debtRepaymentSummary(0, 50), { paid: 0, coveredCharges: 0, paydown: 0 });
  });
});

describe("buildSnowballPlan — minimums", () => {
  test("a debt owing less than its minimum is planned at its balance, not the minimum", () => {
    const plan = buildSnowballPlan({
      income: 1000,
      strategy: "snowball",
      spending: [],
      debts: [
        { accountId: 1, label: "Card A", balance: 20, apr: 24, minPayment: 35 },
        { accountId: 2, label: "Card B", balance: 2000, apr: 22, minPayment: 50 },
      ],
    });
    const a = plan.lines.find((l) => l.accountId === 1)!;
    assert.equal(a.planned, 20);
    assert.equal(plan.minimumsPlanned, 70);
    // Everything else still sweeps onto the next debt: 1000 − 70 = 930 extra.
    assert.equal(plan.lines.find((l) => l.accountId === 2)!.planned, 980);
    assert.equal(plan.lines.reduce((s, l) => s + l.planned, 0), 1000);
  });
});
