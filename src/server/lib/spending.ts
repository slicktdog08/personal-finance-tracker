// What counts as spending, as pure arithmetic — the one place the rule lives outside SQL.
//
// Spending is filed once, at purchase time, in the purchase's own category. Money that only
// moves (NON_SPENDING_CATEGORIES: transfers, debt repayment, investing, savings) is neither
// spending nor income. Everything else is netted PER CATEGORY, debits minus credits:
//
//   net > 0  → spending in that category   (a refund lowers the category it refunds)
//   net < 0  → income                      (deposits; a category repaid more than it lent)
//
// So a month's outgoing is exactly the sum of its category chart and income is exactly what is
// left over: the dashboard's headline, its category chart, the budget and the MCP tools all read
// the same two numbers and cannot drift apart. No DB access here, so the rule is unit-testable.

import { CASH_SOURCE_CATEGORY, NON_SPENDING_CATEGORIES } from "@/constants/enums";

const NON_SPENDING = new Set<string>(NON_SPENDING_CATEGORIES);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** True for a category whose rows only move money (never spending, never income). */
export function isNonSpendingCategory(category: string | null | undefined): boolean {
  return category != null && NON_SPENDING.has(category);
}

export interface CategorySpendRow {
  category: string | null;
  total: string;
}

/**
 * Per-category nets (debits − credits; `null` = uncategorized) → the spend rows, largest first.
 * Categories that net to zero or below drop out, and so does anything non-spending.
 *
 * `held` is the month's pocket-cash correction (cash-offsets.md): cash withdrawn but still in
 * your pocket was not spent, so it comes off the Cash slice — the one bucket that means "cash
 * whose fate is unknown". A negative `held` is cash drawn down from an earlier month: real
 * spending with no withdrawal of its own this month, so a Cash row is created for it.
 */
export function shapeCategorySpend(byCat: Map<string | null, number>, held: number): CategorySpendRow[] {
  const rows = [...byCat]
    .filter(([category, total]) => total > 0 && !isNonSpendingCategory(category))
    .map(([category, total]) => ({ category, total: round2(total) }));

  if (held !== 0) {
    const cash = rows.find((r) => r.category === CASH_SOURCE_CATEGORY);
    if (cash) cash.total = Math.max(0, round2(cash.total - held));
    else if (held < 0) rows.push({ category: CASH_SOURCE_CATEGORY, total: round2(-held) });
  }

  return rows
    .filter((r) => r.total > 0)
    .sort((a, b) => b.total - a.total)
    .map((r) => ({ category: r.category, total: r.total.toFixed(2) }));
}

/**
 * A month's income and outgoing from the same per-category nets the category chart is built
 * from. Outgoing is the sum of `shapeCategorySpend`, so the headline can never disagree with
 * the chart under it; income is every category that netted in your favor.
 */
export function flowFromCategoryNets(byCat: Map<string | null, number>, held: number): { income: number; outgoing: number } {
  const outgoing = shapeCategorySpend(byCat, held).reduce((s, r) => s + Number(r.total), 0);
  let income = 0;
  for (const [category, total] of byCat) {
    if (total < 0 && !isNonSpendingCategory(category)) income -= total;
  }
  return { income: round2(income), outgoing: round2(outgoing) };
}

/**
 * How a month's debt payments split. `paid` is every payment toward a card or loan; the part
 * that only paid back that month's own card purchases is `coveredCharges`, the rest is
 * `paydown` of balances carried in. Neither part is spending — the split is information.
 */
export interface DebtRepaymentSummary {
  paid: number;
  coveredCharges: number;
  paydown: number;
}

export function debtRepaymentSummary(paid: number, coveredCharges: number): DebtRepaymentSummary {
  const p = Math.max(0, round2(paid));
  const covered = Math.min(p, Math.max(0, round2(coveredCharges)));
  return { paid: p, coveredCharges: covered, paydown: round2(p - covered) };
}
