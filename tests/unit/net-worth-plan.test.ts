import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { buildNetWorthPlan, savingsDestinations, sweepDestinations, emergencyTarget, monthsUntil, type GoalForPlan } from "@/server/lib/budget";
import { computeNetWorthStats, trailingMonthlySpend, addMonths } from "@/server/lib/net-worth-stats";

const goal = (over: Partial<GoalForPlan>): GoalForPlan => ({
  id: 1,
  name: "Goal",
  goalType: "savings",
  status: "active",
  targetAmount: 1000,
  targetMonths: null,
  targetDate: null,
  funded: 0,
  ...over,
});

describe("savingsDestinations", () => {
  test("emergency fund first (sized in months), then goals in order, then Invest", () => {
    const d = savingsDestinations({
      goals: [
        goal({ id: 2, name: "Trip", targetAmount: 1200, targetDate: "2027-06-30" }),
        goal({ id: 1, name: "Emergency fund", goalType: "emergency_fund", targetMonths: 3, targetAmount: 0, funded: 2000 }),
      ],
      monthlySpend: 1500,
      year: 2027,
      month: 1,
    });
    assert.deepEqual(
      d.map((x) => [x.key, x.room]),
      [
        ["goal:1", 2500], // 3 × 1500 − 2000 already held
        ["goal:2", 200], // 1200 over Jan..Jun = 6 months
        ["invest", null],
      ],
    );
  });

  test("funded, archived and debt-payoff goals drop out; Invest always remains", () => {
    const d = savingsDestinations({
      goals: [
        goal({ id: 1, funded: 1000 }),
        goal({ id: 2, status: "archived" }),
        goal({ id: 3, goalType: "debt_payoff" }),
      ],
      monthlySpend: 0,
      year: 2027,
      month: 1,
    });
    assert.deepEqual(d.map((x) => x.key), ["invest"]);
  });
});

describe("sweepDestinations", () => {
  test("fills in order and the open-ended last stop takes the rest", () => {
    assert.deepEqual(
      sweepDestinations(
        [
          { key: "a", label: "A", goalId: 1, room: 300 },
          { key: "b", label: "B", goalId: 2, room: 500 },
          { key: "invest", label: "Invest", goalId: null, room: null },
        ],
        1000,
      ),
      [300, 500, 200],
    );
  });

  test("a short month funds only the first destinations; nothing goes negative", () => {
    const dests = [
      { key: "a", label: "A", goalId: 1, room: 300 },
      { key: "invest", label: "Invest", goalId: null, room: null },
    ];
    assert.deepEqual(sweepDestinations(dests, 120), [120, 0]);
    assert.deepEqual(sweepDestinations(dests, -50), [0, 0]);
  });
});

describe("buildNetWorthPlan", () => {
  const debts = [
    { accountId: 10, label: "Card A", balance: 400, apr: 24.99, minPayment: 35 },
    { accountId: 11, label: "Loan B", balance: 9000, apr: 4.5, minPayment: 120 },
  ];

  test("every debt at its minimum, never the target; the leftover sweeps to savings", () => {
    const p = buildNetWorthPlan({
      income: 5000,
      debts,
      spending: [{ category: "Food", planned: 2000 }],
      destinations: [
        { key: "goal:1", label: "Emergency fund", goalId: 1, room: 1000 },
        { key: "invest", label: "Invest", goalId: null, room: null },
      ],
    });
    const debt = p.lines.filter((l) => l.kind === "debt");
    assert.deepEqual(debt.map((l) => [l.label, l.planned, l.isTarget]), [
      ["Card A", 35, false],
      ["Loan B", 120, false],
    ]);
    const sav = p.lines.filter((l) => l.kind === "savings");
    assert.deepEqual(sav.map((l) => [l.label, l.goalId, l.planned, l.isTarget]), [
      ["Emergency fund", 1, 1000, false],
      ["Invest", null, 1845, true],
    ]);
    assert.equal(p.savingsPlanned, 2845);
    assert.equal(p.shortfall, 0);
    // The plan spends exactly the income.
    assert.equal(p.lines.reduce((s, l) => s + l.planned, 0), 5000);
  });

  test("spending past income is a shortfall and saves nothing", () => {
    const p = buildNetWorthPlan({
      income: 1000,
      debts: [],
      spending: [{ category: "Rent", planned: 1200 }],
      destinations: [{ key: "invest", label: "Invest", goalId: null, room: null }],
    });
    assert.equal(p.shortfall, 200);
    assert.equal(p.savingsPlanned, 0);
  });
});

describe("helpers", () => {
  test("emergencyTarget uses months × spend, else the stored amount", () => {
    assert.equal(emergencyTarget({ targetMonths: 3, targetAmount: 999 }, 2000), 6000);
    assert.equal(emergencyTarget({ targetMonths: null, targetAmount: 999 }, 2000), 999);
    assert.equal(emergencyTarget({ targetMonths: 3, targetAmount: 999 }, 0), 999);
  });

  test("monthsUntil counts this month and the target's month; never below 1", () => {
    assert.equal(monthsUntil("2027-03-15", 2027, 1), 3);
    assert.equal(monthsUntil("2026-12-01", 2027, 1), 1);
  });

  test("addMonths crosses year boundaries", () => {
    assert.equal(addMonths(2026, 11, 0), "2026-11");
    assert.equal(addMonths(2026, 11, 3), "2027-02");
  });

  test("trailingMonthlySpend averages spend, skipping excluded categories and refunds", () => {
    const avg = trailingMonthlySpend(
      [
        { rows: [{ category: "Food", total: 600 }, { category: "Transfer", total: 5000 }] },
        { rows: [{ category: "Food", total: 400 }, { category: "Gas", total: -50 }] },
      ],
      ["Transfer"],
    );
    assert.equal(avg, 500);
  });
});

describe("computeNetWorthStats", () => {
  const base = {
    year: 2027,
    month: 1,
    plannedIncome: 5000,
    actualIncome: 5000,
    unplannedSpend: 100,
    carryCost: { interest: 30, rewards: 10 },
    plannedInterest: 30,
    netWorthStart: 10000,
    netWorthNow: 11500,
    cashNow: 6000,
    monthlySpend: 2000,
    targetMonths: 3,
  };

  test("kept = income − spending − interest; rate, change and runway", () => {
    const s = computeNetWorthStats({
      ...base,
      lines: [
        { kind: "category", planned: 3000, actual: 2800 },
        { kind: "debt", planned: 150, actual: 150 },
        { kind: "savings", planned: 1850, actual: 0, goalId: null },
      ],
      goals: [],
    });
    assert.equal(s.saved.planned, 1970); // 5000 − 3000 − 30
    assert.equal(s.saved.actual, 2080); // 5000 − 2800 − 100 − 30 + 10
    assert.equal(s.saved.rate.planned, 0.394);
    assert.equal(s.saved.rate.actual, 0.416);
    assert.equal(s.netWorth.change, 1500);
    assert.equal(s.runway.months, 3);
  });

  test("goal ETA at this month's planned amount; null when unfunded this month", () => {
    const s = computeNetWorthStats({
      ...base,
      lines: [{ kind: "savings", planned: 500, actual: 0, goalId: 1 }],
      goals: [
        { id: 1, name: "Emergency fund", goalType: "emergency_fund", target: 6000, funded: 4600, emoji: null, color: "#000" },
        { id: 2, name: "Trip", goalType: "savings", target: 1000, funded: 0, emoji: null, color: "#000" },
        { id: 3, name: "Done", goalType: "savings", target: 100, funded: 100, emoji: null, color: "#000" },
      ],
    });
    // 1400 left at 500/mo → 3 months: Jan, Feb, Mar.
    assert.equal(s.goals[0].eta, "2027-03");
    assert.equal(s.goals[1].eta, null);
    assert.equal(s.goals[2].done, true);
  });
});
