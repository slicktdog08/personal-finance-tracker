// Pure math behind the net-worth headline on /budget (and the MCP get_budget payload): savings
// rate, net-worth change, emergency runway, goal ETAs. No DB — callers pass already-loaded
// figures. See planning/features/net-worth-focus.md.

import { round2 } from "@/server/lib/budget";

export interface StatsLine {
  kind: "category" | "debt" | "savings";
  planned: number;
  actual: number;
  goalId?: number | null;
}

export interface StatsGoal {
  id: number;
  name: string;
  goalType: string;
  target: number; // already resolved (emergency fund = months × spend)
  funded: number;
  emoji: string | null;
  color: string;
}

export interface NetWorthStats {
  /**
   * Kept = income − spending − interest (+ rewards). Debt principal and every savings destination
   * count as kept: they all raise net worth. Rate = kept ÷ income. Null when there's no income.
   */
  saved: { planned: number | null; actual: number; rate: { planned: number | null; actual: number | null } };
  /** Month-end net worth vs. the previous month-end. Actual includes market moves. */
  netWorth: { start: number | null; now: number | null; change: number | null; plannedChange: number | null };
  /** Cash on hand ÷ trailing monthly spending, against the emergency-fund target. */
  runway: { months: number | null; targetMonths: number; cash: number | null; monthlySpend: number };
  /** Per goal: when it reaches its target at this month's planned amount (YYYY-MM), null if never. */
  goals: { goalId: number; name: string; emoji: string | null; color: string; target: number; funded: number; plannedMonthly: number; eta: string | null; done: boolean }[];
}

/** YYYY-MM `n` months after (year, month); n = 0 is the month itself. */
export function addMonths(year: number, month: number, n: number): string {
  const i = year * 12 + (month - 1) + n;
  return `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
}

export function computeNetWorthStats(input: {
  year: number;
  month: number;
  plannedIncome: number | null;
  actualIncome: number;
  lines: StatsLine[];
  /** Spending outside any line this month (counts against actual kept). */
  unplannedSpend: number;
  carryCost: { interest: number; rewards: number };
  /** Interest the plan expects this month on carried balances (balance × APR / 12). */
  plannedInterest: number;
  netWorthStart: number | null;
  netWorthNow: number | null;
  cashNow: number | null;
  monthlySpend: number;
  targetMonths: number;
  goals: StatsGoal[];
}): NetWorthStats {
  const spendPlanned = input.lines.filter((l) => l.kind === "category").reduce((s, l) => s + l.planned, 0);
  const spendActual = input.lines.filter((l) => l.kind === "category").reduce((s, l) => s + Math.max(0, l.actual), 0);

  const plannedKept = input.plannedIncome != null ? round2(input.plannedIncome - spendPlanned - input.plannedInterest) : null;
  const actualKept = round2(
    input.actualIncome - spendActual - input.unplannedSpend - input.carryCost.interest + input.carryCost.rewards,
  );
  const rate = (kept: number | null, income: number | null) =>
    kept != null && income != null && income > 0 ? Math.round((kept / income) * 1000) / 1000 : null; // fraction, 0.1% precision

  const change =
    input.netWorthStart != null && input.netWorthNow != null ? round2(input.netWorthNow - input.netWorthStart) : null;

  const plannedBy = new Map<number, number>();
  for (const l of input.lines) {
    if (l.kind === "savings" && l.goalId != null) plannedBy.set(l.goalId, (plannedBy.get(l.goalId) ?? 0) + l.planned);
  }

  return {
    saved: {
      planned: plannedKept,
      actual: actualKept,
      rate: { planned: rate(plannedKept, input.plannedIncome), actual: rate(actualKept, input.actualIncome) },
    },
    netWorth: { start: input.netWorthStart, now: input.netWorthNow, change, plannedChange: plannedKept },
    runway: {
      months: input.cashNow != null && input.monthlySpend > 0 ? round2(input.cashNow / input.monthlySpend) : null,
      targetMonths: input.targetMonths,
      cash: input.cashNow,
      monthlySpend: round2(input.monthlySpend),
    },
    goals: input.goals.map((g) => {
      const plannedMonthly = round2(plannedBy.get(g.id) ?? 0);
      const remaining = Math.max(0, round2(g.target - g.funded));
      const done = remaining <= 0;
      // Months of this pace it takes, counting this month as the first.
      const eta = done
        ? addMonths(input.year, input.month, 0)
        : plannedMonthly > 0
          ? addMonths(input.year, input.month, Math.ceil(remaining / plannedMonthly) - 1)
          : null;
      return { goalId: g.id, name: g.name, emoji: g.emoji, color: g.color, target: g.target, funded: g.funded, plannedMonthly, eta, done };
    }),
  };
}

/** Average monthly net spending over the trailing months given (each a list of category totals). */
export function trailingMonthlySpend(
  months: { rows: { category: string | null; total: number }[] }[],
  excluded: readonly string[],
): number {
  if (!months.length) return 0;
  const skip = new Set(excluded);
  const totals = months.map((m) =>
    m.rows.filter((r) => !(r.category != null && skip.has(r.category))).reduce((s, r) => s + Math.max(0, r.total), 0),
  );
  return round2(totals.reduce((s, t) => s + t, 0) / totals.length);
}
