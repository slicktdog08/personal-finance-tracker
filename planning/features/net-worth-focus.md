# Feature: Net-worth focus (budget mode + app-wide focus)

**Status:** in-progress (branch `feat/net-worth-focus`, migration 0037) · **Entry:** `/budget` setup wizard, Settings → Focus

> Intent confirmed with the owner on 2026-11-29 (four questions: where the leftover goes, what the
> headline shows, the low-APR loan, how the focus switches). Values below are illustrative.

## Intent / why
The budget was built around getting out of high-interest debt: the snowball/avalanche generator,
the "debt-free by" projection, the dashboard payoff widget and the advisor's payoff prompts. Once
that debt is gone, the app keeps framing every month as a payoff month, which no longer matches the
goal. The new goal is **saving and growing net worth**, and the owner wants to steer it rather than
have the app assume payoff.

Decisions:
- **Leftover goes down a priority list** of savings destinations, filled in order, the same sweep
  the snowball used on debts: emergency fund up to N months of expenses → savings goals (in
  `sort_order`) → a catch-all "Invest / retirement" destination.
- **Low-APR debt stays at minimum** (the existing `SNOWBALL_MIN_APR` / `isSnowballDebt` rule). It is
  never a destination in this mode.
- **Credit cards are pay-in-full lines**, not debt to attack, but they still plan only their
  minimum. Card spending is already counted in the category lines, and paying back new charges is
  rebalancing, not payoff (the debt-line `actual` rule). Planning the full statement too would
  count the same money twice. Never a target.
- **The focus is app-wide** (`app_settings` key `financial_focus`: `debt_payoff | net_worth`). It
  switches the wizard's default mode and copy, the `/budget` headline, the dashboard widget and the
  MCP advisor framing all together. Switching back to payoff stays one click.

## What it does
- New budget mode **Grow net worth** (`net_worth`) next to Debt snowball / Copy last month / Blank.
  The draft is spending from history + every debt at its minimum, then the leftover pie split
  across destination lines. Lock-pool, sliders and auto-rebalance work unchanged; with auto-rebalance
  on, the sweep target is the first unfilled destination, not a debt.
- The `/budget` headline replaces the payoff projection with four stats:
  - **Savings rate** = Σ destination lines ÷ income, planned vs. actual.
  - **Net-worth change** this month, planned vs. actual, with a trend line (`get_balance_trends`).
  - **Emergency runway** = cash on hand ÷ trailing monthly spending, against the target months.
  - **Goal ETAs** = when each goal hits its target at the planned monthly amount.
- The dashboard `DebtPayoff` widget is swapped for a `NetWorthGrowth` widget when the focus is
  `net_worth` (same layout slot, so no layout migration).

## How it works
- Focus: `src/server/focus.ts` (`getFinancialFocus`, `writeFinancialFocus`), action
  `src/server/actions/focus.ts` `setFinancialFocus`, control `src/components/budget/FocusSwitch.tsx`
  in the `/budget` hero card (it replaces the Snowball/Avalanche/Manual switch under net worth).
- Pure logic `src/server/lib/budget.ts`: `savingsDestinations`, `sweepDestinations`,
  `buildNetWorthPlan({ income, spending, debts, destinations })` — same pie as `buildSnowballPlan`. Destinations are `{ key, label, goalId|null, room }`,
  where `room` is what it can still absorb this month (emergency fund: target − funded, capped;
  goals: remaining to target or a per-month cap from the target date; Invest: unbounded). The sweep
  fills them in order and never strands money (the last destination is unbounded).
- `src/server/lib/net-worth-stats.ts` `computeNetWorthStats`: kept = income − spending − interest
  (+ rewards) — debt principal and every destination raise net worth, so both count as kept. Planned
  uses the plan's category lines and expected interest on parked (low-APR) balances; actual uses
  actual income, category actuals, unplanned spend and the month's carry cost. Net-worth change
  is month-end vs. previous month-end from `getBalanceTrends` (markets included). Runway = cash on
  hand ÷ `getTrailingMonthlySpend` (3 prior months). Query wrapper: `getNetWorthSummary(view)`.
- UI: wizard `NetWorthBoard` in `BudgetSetup.tsx`; `/budget` swaps the KPI row for
  `NetWorthTiles` and the payoff callout for `NetWorthCallout`, and moves Debts below Savings.
  Dashboard: `NetWorthGrowth` in the `debt-payoff` layout slot.
- Enums `src/constants/enums.ts`: `BUDGET_MODES` += `net_worth`, `FINANCIAL_FOCUS` + meta. Copy in
  `BUDGET_MODE_META` must not mention debt payoff for this mode.
- Wizard `src/components/budget/BudgetSetup.tsx`: mode card + destination rows (reorder, set the
  emergency months target); default mode follows the focus.
- MCP: `get_budget` returns `focus` + the four stats; `prompts.ts` payoff prompts are gated on
  `debt_payoff`, and a "Net-worth check-in" prompt is added for `net_worth`.

## Non-obvious logic / edge cases
- A goal-backed savings line's actual is the goal's contributions logged this month
  (`goalContributionsBetween`). Plain savings lines keep the cash-growth check. The Invest line has
  no actual yet: a retirement balance change mixes deposits with market moves. Counting transfers
  into investment accounts is the planned follow-up.
- Emergency fund is a savings goal with `goal_type = emergency_fund` and a `target_months` value.
  `getGoalsWithProgress` recomputes its `targetAmount` on every read (months × trailing spending);
  the stored amount is only the fallback when there's no spending history.
- Destination "funded" uses the goal's `backed` amount (after the funding-account reality check).
- With auto-rebalance on, the Invest line is the sink: `applyRebalance` sets a savings target to
  income − every other line (no minimum, no balance cap).
- Months already finalized keep their mode and their payoff framing, so history is not rewritten.

## Data model
- `budget_lines.goal_id` (nullable FK → `savings_goals`, SET NULL) so each destination line maps to
  a goal. `budget_lines.kind` stays `savings`. One migration.
- `savings_goals.target_months` (nullable DECIMAL) for the emergency-fund goal.
- `app_settings` row `financial_focus` (no migration).

## Related
- [budget.md](budget.md), [savings-goals.md](savings-goals.md), [dashboard.md](dashboard.md),
  [ai-advisor.md](ai-advisor.md)
