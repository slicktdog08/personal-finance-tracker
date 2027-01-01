import "server-only";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAdvisorProfile } from "./advisor-context";
import { computePace } from "@/server/pace";
import { currentPeriodLabel, dailyRow, fail, money, money0, ok, resolvePeriodLabel, trailingPeriodLabels } from "./result";
import {
  getAccounts,
  getBalanceHistory,
  getBalanceTrends,
  netWorthOf,
  getAssets,
  getRetirementAccounts,
  getBudgetView,
  getCashHeld,
  getCashOnHand,
  getCashProjection,
  getCashflowByPeriod,
  getDebtRepaymentSummary,
  getCategoryOptionsRich,
  getCategorySpend,
  getDailyCashOnHand,
  getDebtInputs,
  getGoalsWithProgress,
  getInstances,
  getLatestPeriod,
  getLiabilityAccounts,
  getLiabilityStartBalances,
  getPaySchedule,
  getPendingTransactions,
  getPeriodByLabel,
  getStatusConfig,
  getTransactionsPage,
  getUncategorizedCount,
  getNetWorthSummary,
} from "@/server/queries";
import { getFinancialFocus } from "@/server/focus";
import { FINANCIAL_FOCUS_META } from "@/constants/enums";
import { monthlyInterest } from "@/server/lib/debt";
import { liquidTotal } from "@/server/lib/liquid";
import { projectPayoff } from "@/server/lib/budget";
import { resolvePaydays, todayIso } from "@/server/lib/pay-schedule";
import { monthBounds, parsePeriodLabel } from "@/server/lib/period";
import { daysBetween } from "@/server/lib/trends";
import { cardRebalanceFrom, rebalancePlans } from "@/server/lib/card-rebalance";
import { DEBT_STRATEGIES } from "@/constants/enums";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const periodArg = z
  .string()
  .regex(/^\d{4}-\d{1,2}$/)
  .optional()
  .describe("Month as YYYY-MM. Defaults to the current month.");

/** Bill instances for a month, decorated with whether the status means money has left. */
async function billsForPeriod(label: string) {
  const [period, statuses] = await Promise.all([getPeriodByLabel(label), getStatusConfig()]);
  if (!period) return null;
  const settled = new Map(statuses.map((s) => [s.name, s.isSettled]));
  const rows = await getInstances(period.id);
  return rows.map((b) => ({
    instanceId: b.id,
    billId: b.billId,
    name: b.name,
    amount: money(b.amount),
    dueDay: b.dueDay,
    status: b.status,
    settled: settled.get(b.status) ?? false,
    isDebt: b.isDebt,
    cancelled: b.isCancel,
    paymentType: b.paymentType,
  }));
}

const MAX_HISTORY_DAYS = 90;
// claude.ai cuts results off at ~150k characters, and a silently truncated history would mislead.
const MAX_HISTORY_CHARS = 140_000;

const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "Not a real calendar date.");

export function registerReadTools(server: McpServer) {
  server.registerTool(
    "get_advisor_context",
    {
      title: "Advisor context",
      description:
        "Call this FIRST in any advisory conversation. Returns the app-wide `focus` (debt_payoff or net_worth — frame advice by it), the standing financial plan (income, debt strategy, rent target, emergency fund rules), known data caveats, today's date and the latest tracked month. Cheap to call. If the plan here is out of date, offer to fix it with update_advisor_profile.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const [latest, profile, focus] = await Promise.all([getLatestPeriod(), getAdvisorProfile(), getFinancialFocus()]);
      return ok({
        today: todayIso(),
        currentPeriod: currentPeriodLabel(),
        latestTrackedPeriod: latest?.label ?? null,
        // The owner's chosen focus, set in the app. It outranks any older strategy text in the profile.
        focus: { value: focus, ...FINANCIAL_FOCUS_META[focus] },
        ...profile,
      });
    },
  );

  server.registerTool(
    "get_financial_snapshot",
    {
      title: "Financial snapshot",
      description:
        "One-call overview of where things stand right now: cash by account, pocket cash, `liquid` (cash plus brokerage and crypto, before taxes and market moves; retirement excluded), every liability with balance/APR/minimum and this month's interest cost, unsettled bills for the current month, savings goals, next payday, and the uncategorized-transaction backlog. Use before answering any 'how am I doing' question.",
      inputSchema: z.object({ period: periodArg }),
      annotations: READ_ONLY,
    },
    async ({ period }) => {
      const label = resolvePeriodLabel(period);
      if (!label) return fail(`Invalid period "${period}". Use YYYY-MM.`);
      const today = todayIso();
      const [cash, pocket, liabilities, bills, goals, schedule, uncategorized, retirementAccts, assetRows] = await Promise.all([
        getCashOnHand(),
        getCashHeld(label),
        getLiabilityAccounts(),
        billsForPeriod(label),
        getGoalsWithProgress(),
        getPaySchedule(),
        getUncategorizedCount(),
        getRetirementAccounts(),
        getAssets(),
      ]);

      // Owned but not spendable — net worth only, never cash.
      const retirement = retirementAccts.map((a) => ({ accountId: a.id, label: a.label, institution: a.institution, type: a.accountType, balance: money(a.balance), asOf: a.asOf }));
      const retirementTotal = retirement.reduce((s, a) => s + (a.balance ?? 0), 0);
      const ownedAssets = assetRows.map((a) => ({ assetId: a.id, name: a.name, kind: a.kind, value: money(a.value), asOf: a.asOf }));
      const assetsTotal = ownedAssets.reduce((s, a) => s + (a.value ?? 0), 0);

      const cashAccounts = cash.map((a) => ({
        accountId: a.id,
        label: a.label,
        accountNumber: a.accountNumber,
        type: a.accountType,
        balance: money(a.balance),
        asOf: a.asOf,
      }));
      const cashTotal = cashAccounts.reduce((s, a) => s + (a.balance ?? 0), 0);

      const liquid = liquidTotal(
        cashTotal,
        retirementAccts.map((a) => ({ ...a, name: a.label || a.institution || `Account ${a.id}` })),
      );

      const debts = liabilities
        .filter((l) => l.active)
        .map((l) => {
          const balance = money(l.balance);
          const apr = money(l.apr);
          return {
            accountId: l.id,
            label: l.label,
            institution: l.institution,
            type: l.accountType,
            balance,
            creditLimit: money(l.creditLimit),
            apr,
            minPayment: money(l.minPayment),
            monthlyInterest: money(monthlyInterest(balance, apr)),
            asOf: l.asOf,
            linkedBillId: l.billId,
          };
        });
      const debtTotal = debts.reduce((s, d) => s + (d.balance ?? 0), 0);
      const creditUsed = debts.filter((d) => d.type === "Credit").reduce((s, d) => s + (d.balance ?? 0), 0);
      const creditLimit = debts.filter((d) => d.type === "Credit").reduce((s, d) => s + (d.creditLimit ?? 0), 0);

      const unsettledBills = (bills ?? []).filter((b) => !b.settled && !b.cancelled);
      const paydays = schedule ? resolvePaydays(schedule, today) : null;

      return ok({
        today,
        period: label,
        cash: { accounts: cashAccounts, total: money0(cashTotal) },
        pocketCash: { held: money0(pocket.closing), countedOn: pocket.countedOn },
        liabilities: {
          accounts: debts,
          total: money0(debtTotal),
          monthlyInterest: money0(debts.reduce((s, d) => s + (d.monthlyInterest ?? 0), 0)),
          creditUtilization: creditLimit > 0 ? Math.round((creditUsed / creditLimit) * 1000) / 10 : null,
        },
        // cashTotal already includes the wallet, so pocketCash must not be added again.
        netCashPosition: money0(cashTotal - debtTotal),
        liquid: {
          cash: liquid.cash,
          investments: liquid.investments,
          total: liquid.total,
          note: "Cash plus brokerage and crypto at market value. Selling can trigger taxes and take days to settle, so budget from `cash`, not this. Excludes retirement accounts.",
        },
        retirement: { accounts: retirement, total: money0(retirementTotal), note: "Not cash on hand; counts toward net worth. The Investment-type accounts here are also in `liquid`, so never add the two." },
        assets: { items: ownedAssets, total: money0(assetsTotal), note: "Resale value; not spendable; counts toward net worth only." },
        netWorth: money0(cashTotal + retirementTotal + assetsTotal - debtTotal),
        bills: bills
          ? {
              count: bills.length,
              unsettled: unsettledBills,
              unsettledTotal: money0(unsettledBills.reduce((s, b) => s + (b.amount ?? 0), 0)),
            }
          : { note: `No bills tracked for ${label} yet.` },
        goals: goals
          .filter((g) => g.status === "active")
          .map((g) => ({
            goalId: g.id,
            name: g.name,
            target: money0(g.targetAmount),
            funded: money0(g.funded),
            backedByAccount: money0(g.backed),
            shortfall: money0(g.shortfall),
            targetDate: g.targetDate,
          })),
        paySchedule: schedule
          ? { frequency: schedule.frequency, takeHomePerCheck: money(schedule.takeHome), nextPayday: paydays?.next ?? null }
          : null,
        uncategorizedTransactions: uncategorized,
      });
    },
  );

  server.registerTool(
    "get_period_summary",
    {
      title: "Month summary",
      description:
        "Income vs. spending for one month, spending by category, bills (planned / settled / outstanding) and the budget plan-vs-actual if a budget exists. The core tool for 'how did last month go' and 'where is my money going'. `cashflow.spending` is the sum of `spendingByCategory`: purchases, fees and interest, counted once when they happen. Transfers, payments to cards and loans, investing and savings are neither spending nor income; the month's debt payments are in `debtRepayment` (`paid`, of which `coveredCharges` only paid back this month's own card purchases and `paydown` reduced earlier balances). A refund lowers its category instead of counting as income. Cash withdrawals are reconciled so nothing is double counted.",
      inputSchema: z.object({ period: periodArg }),
      annotations: READ_ONLY,
    },
    async ({ period }) => {
      const label = resolvePeriodLabel(period);
      if (!label) return fail(`Invalid period "${period}". Use YYYY-MM.`);
      const [flows, categories, bills, budget, debtRepayment] = await Promise.all([
        getCashflowByPeriod(),
        getCategorySpend(label),
        billsForPeriod(label),
        getBudgetView(label),
        getDebtRepaymentSummary(label),
      ]);
      const month = flows.filter((f) => f.label === label);
      const income = money0(month.find((f) => f.direction === "Credit")?.total);
      const spending = money0(month.find((f) => f.direction === "Debit")?.total);
      const settledBills = (bills ?? []).filter((b) => b.settled && !b.cancelled);
      const openBills = (bills ?? []).filter((b) => !b.settled && !b.cancelled);

      return ok({
        period: label,
        cashflow: { income, spending, net: money0(income - spending) },
        debtRepayment: {
          paid: money0(debtRepayment.paid),
          coveredCharges: money0(debtRepayment.coveredCharges),
          paydown: money0(debtRepayment.paydown),
        },
        spendingByCategory: categories.map((c) => ({ category: c.category ?? "Uncategorized", amount: money0(c.total) })),
        bills: bills
          ? {
              planned: money0((bills ?? []).filter((b) => !b.cancelled).reduce((s, b) => s + (b.amount ?? 0), 0)),
              settled: money0(settledBills.reduce((s, b) => s + (b.amount ?? 0), 0)),
              outstanding: openBills.map((b) => ({ instanceId: b.instanceId, name: b.name, amount: b.amount, dueDay: b.dueDay, status: b.status })),
            }
          : null,
        budget: budget
          ? {
              budgetId: budget.id,
              mode: budget.mode,
              strategy: budget.strategy,
              plannedIncome: money(budget.plannedIncome),
              actualIncome: money0(budget.actualIncome),
              lines: budget.lines.map((l) => ({
                lineId: l.id,
                kind: l.kind,
                label: l.label,
                category: l.category,
                accountId: l.accountId,
                planned: money0(l.planned),
                actual: money0(l.actual),
                remaining: money0(l.planned - l.actual),
                isTarget: l.isTarget,
                // Debt lines: actual = payoff (payments beyond new charges on the card); paid = every linked
                // payment; charged = new spending on the card this month, which paid only rebalances.
                ...(l.kind === "debt" ? { paid: money0(l.paid), charged: money0(l.charged) } : {}),
              })),
              plannedTotal: money0(budget.lines.reduce((s, l) => s + l.planned, 0)),
              actualTotal: money0(budget.lines.reduce((s, l) => s + l.actual, 0)),
              cash: budget.cash,
            }
          : null,
      });
    },
  );

  server.registerTool(
    "get_spending_trends",
    {
      title: "Spending trends",
      description:
        "Income, spending and net for each of the last N months, plus a category × month matrix. Use to spot drift ('dining has doubled since June') and to estimate a realistic monthly burn. Spending is purchases, fees and interest only — transfers and payments to cards and loans are not in it (see get_period_summary's `debtRepayment`), so each month's spending equals the sum of its category column. Remember months before ~2026-06 may be incomplete.",
      inputSchema: z.object({
        months: z.number().int().min(1).max(12).default(6).describe("How many months back from `endPeriod`."),
        endPeriod: periodArg,
      }),
      annotations: READ_ONLY,
    },
    async ({ months, endPeriod }) => {
      const end = resolvePeriodLabel(endPeriod);
      if (!end) return fail(`Invalid period "${endPeriod}". Use YYYY-MM.`);
      const labels = trailingPeriodLabels(end, months);
      const [flows, perMonth] = await Promise.all([
        getCashflowByPeriod(),
        Promise.all(labels.map((l) => getCategorySpend(l))),
      ]);
      const byLabel = new Map<string, { income: number; spending: number }>();
      for (const f of flows) {
        const row = byLabel.get(f.label) ?? { income: 0, spending: 0 };
        if (f.direction === "Credit") row.income = money0(f.total);
        else if (f.direction === "Debit") row.spending = money0(f.total);
        byLabel.set(f.label, row);
      }
      const categorySet = new Set<string>();
      perMonth.forEach((rows) => rows.forEach((r) => categorySet.add(r.category ?? "Uncategorized")));
      const matrix = [...categorySet].map((category) => ({
        category,
        byMonth: Object.fromEntries(
          labels.map((l, i) => [l, money0(perMonth[i].find((r) => (r.category ?? "Uncategorized") === category)?.total)]),
        ),
      }));
      matrix.sort((a, b) => Object.values(b.byMonth).reduce((s, v) => s + v, 0) - Object.values(a.byMonth).reduce((s, v) => s + v, 0));
      return ok({
        months: labels.map((l) => {
          const row = byLabel.get(l) ?? { income: 0, spending: 0 };
          return { period: l, income: row.income, spending: row.spending, net: money0(row.income - row.spending) };
        }),
        categories: matrix,
      });
    },
  );

  server.registerTool(
    "search_transactions",
    {
      title: "Search transactions",
      description:
        "Find transactions by text, month(s), category, account or direction. Returns the matching page plus totals over the WHOLE match (count, debits, credits). With a search, category, uncategorized or account filter the totals are a literal sum of what matched. With none of those (just months, a direction or pending) `debits` and `credits` leave out money that only moved — transfers, card and loan payments, investing, savings — and `moved` reports how much was sent that way. Use `list_accounts` / `list_categories` for valid ids and names. Keep pageSize modest; ask for a second page rather than dumping everything.",
      inputSchema: z.object({
        search: z.string().optional().describe("Substring match on description / notes."),
        periods: z.array(z.string().regex(/^\d{4}-\d{1,2}$/)).optional().describe("YYYY-MM labels to restrict to."),
        categories: z.array(z.string()).optional(),
        uncategorized: z.boolean().optional().describe("Only transactions with no category."),
        accountIds: z.array(z.number().int()).optional(),
        direction: z.enum(["Debit", "Credit"]).optional(),
        pending: z.boolean().optional().describe("Only charges not yet posted by the bank; omit for all."),
        sort: z.enum(["date", "amount", "description", "category", "account"]).default("date"),
        dir: z.enum(["asc", "desc"]).default("desc"),
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(200).default(50),
      }),
      annotations: READ_ONLY,
    },
    async (q) => {
      const periods = q.periods?.map((p) => resolvePeriodLabel(p));
      if (periods?.some((p) => !p)) return fail("One or more periods are invalid. Use YYYY-MM.");
      const res = await getTransactionsPage({
        search: q.search,
        periodLabels: periods as string[] | undefined,
        categories: q.categories,
        uncategorized: q.uncategorized,
        accountIds: q.accountIds,
        direction: q.direction,
        pending: q.pending,
        sort: q.sort,
        dir: q.dir,
        page: q.page,
        pageSize: q.pageSize,
      });
      return ok({
        total: res.total,
        page: res.page,
        pages: res.pages,
        totals: { debits: money0(res.sumDebit), credits: money0(res.sumCredit), net: money0(res.sumNet), moved: money0(res.sumMoved) },
        transactions: res.rows.map((t) => ({
          transactionId: t.id,
          date: t.txnDate,
          description: t.description,
          amount: money0(t.amount),
          direction: t.direction,
          category: t.category,
          notes: t.notes,
          account: t.accountLabel ?? t.accountNumber,
          accountId: t.accountId,
          period: t.periodLabel,
          billId: t.billId,
          // Parts filed under other categories; `category` holds whatever they don't claim.
          ...(t.splits.length
            ? { splits: t.splits.map((p) => ({ category: p.category, amount: money0(p.amount) })) }
            : {}),
          pending: t.pending,
        })),
      });
    },
  );

  server.registerTool(
    "list_bills",
    {
      title: "List bills",
      description:
        "Every bill instance for a month with amount, due day, status and whether that status counts as settled (money gone). Includes cancelled rows flagged `cancelled`. Use the `instanceId` with `set_bill_status` and `set_bill_amount`.",
      inputSchema: z.object({
        period: periodArg,
        onlyOutstanding: z.boolean().default(false).describe("Drop settled and cancelled bills."),
      }),
      annotations: READ_ONLY,
    },
    async ({ period, onlyOutstanding }) => {
      const label = resolvePeriodLabel(period);
      if (!label) return fail(`Invalid period "${period}". Use YYYY-MM.`);
      const [bills, statuses] = await Promise.all([billsForPeriod(label), getStatusConfig()]);
      if (!bills) return fail(`No month "${label}" exists yet.`);
      const rows = onlyOutstanding ? bills.filter((b) => !b.settled && !b.cancelled) : bills;
      return ok({
        period: label,
        statuses: statuses.map((s) => ({ name: s.name, settled: s.isSettled })),
        total: money0(rows.filter((b) => !b.cancelled).reduce((s, b) => s + (b.amount ?? 0), 0)),
        bills: rows,
      });
    },
  );

  server.registerTool(
    "get_spending_pace",
    {
      title: "Spending pace (discretionary spend vs. break-even)",
      description:
        "The Spending Pace monitor as of today: `status` (green | watch | warning | alert, or `stale` when bank sync is behind), the 7/14/28-day average discretionary spend per day, today's `target` and `breakEven` per day (recomputed daily from income, fixed costs and essentials; income is the month's planned income — budget, else pay schedule — unless `incomeSource` says actual trailing deposits), today's remaining allowance, the projected month-end net, cost of carrying debt, and the leading indicators (charge frequency vs norm, merchant streaks, big nights, card behavior). Status changes slowly by design: Warning needs the 14-day average over break-even for 7 straight days; stepping down needs 7 days below. Indicators are context only.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const v = await computePace();
      if (!v) return fail("No transactions yet.");
      const d = v.today;
      return ok({
        asOf: d.date,
        status: v.stale ? "stale" : d.status,
        computedStatus: d.status,
        averages: { [`${v.config.windows.short}d`]: money(d.avgShort), [`${v.config.windows.mid}d`]: money(d.avgMid), [`${v.config.windows.long}d`]: money(d.avgLong) },
        target: money(d.target),
        breakEven: money(d.breakEven),
        remainingToday: money(v.remainingToday),
        incomeSource: d.incomeSource,
        breakEvenOnActualIncome: money(d.breakEvenActual),
        monthly: { income: money(d.income), plannedIncome: d.plannedIncome != null ? money(d.plannedIncome) : null, actualIncome: money(d.actualIncome), fixed: money(d.fixed), essentials: money(d.essentials), savings: money(d.savings) },
        projectedMonthEndNet: money(v.indicators.monthEnd.projectedNet),
        carryingCost14d: money(v.indicators.carryingCost),
        indicators: {
          frequency: v.indicators.frequency,
          streaks: v.indicators.streaks,
          bigNights: v.indicators.bigNights.map((b) => ({ date: b.date, amount: money(b.amount) })),
          cards: v.indicators.cards,
        },
        topMerchants14d: v.indicators.topMerchants,
        topCategories14d: v.indicators.topCategories.slice(0, 5),
        oneOffs: v.inputs.oneOffs,
        recentChanges: v.timeline.days.filter((x) => x.event).slice(-5).map((x) => ({ date: x.date, ...x.event })),
      });
    },
  );

  server.registerTool(
    "get_card_rebalance",
    {
      title: "Card rebalance (owed to cards this month)",
      description:
        "How far each active credit card is over the balance it started the current month at — the payment that brings it back after charging to it. Before this month's budgeted payoff payment is made, it's measured against the starting balance and excludes the payoff. Once payments linked to the card reach the budget's planned amount (`planPaid`), it's measured against the balance the plan leaves (`target` = start + a month's interest − planned), so charges after the payoff still show. Per card: `start` (balance before the 1st, or the first one recorded this month), `balance` (latest posted balance; a negative balance is a credit, which absorbs new charges — when the bank reports 0 but the start plus this month's posted rows is negative, that credit is used and the bank's figure is in `bankBalance`), `pending` (net pending activity on the card: charges minus credits/payments, which the posted balance doesn't include yet), `pendingPayments` (payments still pending on another account, linked to the card's bill — on their way to the card), `now` = balance + pending − pendingPayments, `change` = now − start, `target` = start (or the plan's balance once `planPaid`), never below 0, `owe` = max(0, now − target). `totalOwe` sums `owe`. Cards missing a start or current balance are listed in `missing`. The charges it pays back are already budgeted in their own categories, so `totalOwe` is cash already spoken for, not new spending. Same figure as the dashboard's \"Pay to rebalance\" widget.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const today = todayIso();
      const { year, month } = parsePeriodLabel(today.slice(0, 7))!;
      const { start: monthStart } = monthBounds(year, month);
      const [liabilities, start, pending, budget] = await Promise.all([
        getLiabilityAccounts(),
        getLiabilityStartBalances(monthStart, today),
        getPendingTransactions(),
        getBudgetView(today.slice(0, 7)),
      ]);
      const r = cardRebalanceFrom(liabilities, start, pending, rebalancePlans(budget?.lines ?? []));
      return ok({
        asOf: today,
        monthStart,
        totalOwe: money0(r.owe),
        cards: r.rows.map((c) => ({
          accountId: c.accountId,
          label: c.label,
          start: money0(c.start),
          startAsOf: c.startAsOf,
          balance: money0(c.balance),
          bankBalance: c.bankBalance != null ? money0(c.bankBalance) : null,
          balanceAsOf: c.nowAsOf,
          pending: money0(c.pending),
          pendingPayments: money0(c.pendingPayments),
          now: money0(c.now),
          change: money0(c.change),
          planPaid: c.planPaid,
          target: money0(c.target),
          owe: money0(c.owe),
        })),
        missing: r.missing,
      });
    },
  );

  server.registerTool(
    "get_debts",
    {
      title: "Debts and payoff projection",
      description:
        "Every liability (balance, APR, minimum, credit limit, monthly interest cost) plus a month-by-month payoff simulation. `monthlyBudget` is the TOTAL paid toward the high-interest debts each month (defaults to the sum of their minimums — pass more to model an aggressive plan). Debts at or under 10% APR ride at their minimum and are listed in `excluded`. Compare strategies by calling twice.",
      inputSchema: z.object({
        strategy: z.enum(DEBT_STRATEGIES).default("avalanche"),
        monthlyBudget: z.number().min(0).optional().describe("Total monthly payment across eligible debts. Default: sum of minimums."),
        startPeriod: periodArg,
      }),
      annotations: READ_ONLY,
    },
    async ({ strategy, monthlyBudget, startPeriod }) => {
      const label = resolvePeriodLabel(startPeriod);
      if (!label) return fail(`Invalid period "${startPeriod}". Use YYYY-MM.`);
      const { year, month } = parsePeriodLabel(label)!;
      const [liabilities, inputs] = await Promise.all([getLiabilityAccounts(), getDebtInputs()]);
      const minimums = inputs.reduce((s, d) => s + (d.minPayment ?? 0), 0);
      const budget = monthlyBudget ?? minimums;
      const projection = projectPayoff({
        debts: inputs,
        strategy,
        monthlyBudget: budget,
        startYear: year,
        startMonth: month,
        compareToMinimums: true,
      });
      return ok({
        debts: liabilities
          .filter((l) => l.active)
          .map((l) => ({
            accountId: l.id,
            label: l.label,
            institution: l.institution,
            type: l.accountType,
            balance: money(l.balance),
            apr: money(l.apr),
            minPayment: money(l.minPayment),
            creditLimit: money(l.creditLimit),
            originalPrincipal: money(l.originalPrincipal),
            monthlyInterest: money(monthlyInterest(money(l.balance), money(l.apr))),
            asOf: l.asOf,
            notes: l.notes,
          })),
        totals: {
          balance: money0(inputs.reduce((s, d) => s + d.balance, 0)),
          minimums: money0(minimums),
          monthlyInterest: money0(inputs.reduce((s, d) => s + (monthlyInterest(d.balance, d.apr) ?? 0), 0)),
        },
        projection: {
          strategy,
          monthlyBudget: money0(budget),
          months: projection.months,
          debtFreeOn: projection.debtFreeOn,
          totalInterest: money0(projection.totalInterest),
          stalls: projection.stalls,
          order: projection.steps.map((s) => ({
            accountId: s.accountId,
            label: s.label,
            paidOffOn: s.paidOffOn,
            monthsToPayoff: s.monthsToPayoff,
            interestPaid: money0(s.interestPaid),
          })),
          minimumsOnly: projection.minimumsOnly
            ? { months: projection.minimumsOnly.months, totalInterest: money0(projection.minimumsOnly.totalInterest), debtFreeOn: projection.minimumsOnly.debtFreeOn }
            : null,
          excludedLowApr: projection.excluded,
          aprThreshold: projection.minApr,
        },
      });
    },
  );

  server.registerTool(
    "get_cash_projection",
    {
      title: "Cash projection",
      description:
        "Day-by-day cash-on-hand forecast to month end from the month's budget: paydays in, bills and debt payments out, everyday spending spread across the remaining days. Returns the projected low point and end balance — the tool for 'can I afford X this month'. Needs a budget for the month; otherwise returns the recorded daily balances only.",
      inputSchema: z.object({ period: periodArg }),
      annotations: READ_ONLY,
    },
    async ({ period }) => {
      const label = resolvePeriodLabel(period);
      if (!label) return fail(`Invalid period "${period}". Use YYYY-MM.`);
      const [view, daily] = await Promise.all([getBudgetView(label), getDailyCashOnHand(label)]);
      const projection = view ? await getCashProjection(view) : null;
      const recorded = daily.filter((d) => d.recorded).map((d) => ({ date: d.date, cash: money0(d.total) }));
      if (!projection) {
        return ok({
          period: label,
          projection: null,
          note: view
            ? "A budget exists but no cash snapshot is recorded for the month, so nothing can be projected."
            : `No budget for ${label}. Create one in the app (/budget) to unlock projections.`,
          recordedDailyCash: recorded.slice(-31),
        });
      }
      return ok({
        period: label,
        projection: {
          asOf: projection.asOf,
          cashNow: money0(projection.start),
          cashMonthStart: money(projection.monthStart),
          projectedEnd: money0(projection.endBalance),
          lowPoint: { date: projection.low.date, cash: money0(projection.low.balance) },
          // Every cash figure above INCLUDES money reserved by savings goals (an emergency fund).
          // These are the same landmarks with it taken out — the ones to advise against.
          spendable: {
            reserved: money0(projection.spendable.reserved),
            now: money0(projection.spendable.now),
            end: money0(projection.spendable.end),
            atLowPoint: money0(projection.spendable.low.balance),
          },
          totals: {
            inflow: money0(projection.totals.inflow),
            bills: money0(projection.totals.bills),
            debt: money0(projection.totals.debt),
            spending: money0(projection.totals.spending),
          },
          // Observed pace (spend so far ÷ days so far) carried forward — what the projection uses.
          everydaySpendPerDay: money0(projection.spreadDaily),
          // The conservative bookend: where the month lands if the budget is spent to the last
          // dollar instead. `daily` climbs as the month closes, so it is NOT a spending forecast.
          ifBudgetFullySpent: {
            remaining: money0(projection.envelope.total),
            perDay: money0(projection.envelope.daily),
            projectedEnd: money0(projection.envelope.endBalance),
          },
          savingsPlanned: money0(projection.savingsPlanned),
          // Why the projected inflow is what it is. A payday whose `arrived` already covers
          // `expected` adds nothing further — the money is inside cashNow. An incomplete one whose
          // date has passed means a deposit the payroll matcher didn't recognise, not missing money.
          paydays: projection.paydays.map((m) => ({
            date: m.date,
            expected: money0(m.expected),
            arrived: money0(m.arrived),
            stillComing: money0(m.residual),
            deposits: m.deposits.length,
          })),
          // Credits in the month that matched no payday — income the plan didn't anticipate.
          unexpectedIncome: money0(projection.months[projection.focusIndex]?.unexpectedIncome ?? 0),
          // Above/below plan: cash as of `asOf` against the month as budgeted from its opening
          // balance (fixed — it only changes if the budget is edited). A bill paid before its due
          // day reads as "below" until that day; that's timing, not overspending.
          vsPlan: (() => {
            const plan = projection.plan;
            if (!plan) return null;
            const planToday = plan.days.find((d) => d.date === projection.asOf)?.balance ?? plan.start;
            return {
              planStart: money0(plan.start),
              planToday: money0(planToday),
              cashToday: money0(projection.start),
              aboveBelowPlan: money0(projection.start - planToday),
              planEnd: money0(plan.endBalance),
              projectedVsPlanEnd: money0(projection.endBalance - plan.endBalance),
            };
          })(),
          upcomingEvents: projection.events.map((e) => ({ date: e.date, kind: e.kind, label: e.label, amount: money0(e.amount) })),
          debt: {
            highInterestNow: money0(projection.debt.hotNow),
            highInterestEnd: money0(projection.debt.hotEnd),
            allNow: money0(projection.debt.allNow),
            allEnd: money0(projection.debt.allEnd),
            monthInterest: money0(projection.debt.interest),
            plannedPayments: money0(projection.debt.payments),
          },
        },
        recordedDailyCash: recorded.slice(-31),
      });
    },
  );

  server.registerTool(
    "get_goals",
    {
      title: "Savings goals",
      description:
        "Savings goals with target, amount contributed, and the reality check: how much of the contributed total the funding account actually still holds (`backed`) and any `shortfall`. Includes contribution counts and status.",
      inputSchema: z.object({ includeInactive: z.boolean().default(false) }),
      annotations: READ_ONLY,
    },
    async ({ includeInactive }) => {
      const goals = await getGoalsWithProgress();
      return ok({
        goals: goals
          .filter((g) => includeInactive || g.status === "active")
          .map((g) => ({
            goalId: g.id,
            name: g.name,
            type: g.goalType,
            status: g.status,
            target: money0(g.targetAmount),
            targetDate: g.targetDate,
            funded: money0(g.funded),
            remaining: money0(g.targetAmount - g.funded),
            contributions: g.contributionCount,
            fundingAccount: g.fundingAccountLabel ?? g.fundingAccountNumber,
            fundingAccountId: g.fundingAccountId,
            fundingAccountBalance: money(g.accountBalance),
            backed: money0(g.backed),
            shortfall: money0(g.shortfall),
            notes: g.notes,
          })),
      });
    },
  );

  server.registerTool(
    "get_budget",
    {
      title: "Budget for a month",
      description:
        "The month's budget plan with every line's planned vs. actual, the leftover target (a debt in payoff mode, the Invest line in net-worth mode), planned vs. actual income, and cash at month start vs. now. A debt line's actual is PAYOFF: linked payments minus new charges on that card this month (paying back new spending only rebalances the card); `paid` and `charged` give both sides. A savings line with a goalId is measured by contributions logged to that goal this month. Under the net_worth focus, `netWorth` adds the savings rate (planned vs. actual), net-worth change this month (markets included), emergency runway in months, and each goal's ETA. Returns null when the month has no budget.",
      inputSchema: z.object({ period: periodArg }),
      annotations: READ_ONLY,
    },
    async ({ period }) => {
      const label = resolvePeriodLabel(period);
      if (!label) return fail(`Invalid period "${period}". Use YYYY-MM.`);
      const [budget, focus] = await Promise.all([getBudgetView(label), getFinancialFocus()]);
      if (!budget) return ok({ period: label, focus, budget: null, note: "No budget for this month." });
      const nw = focus === "net_worth" || budget.mode === "net_worth" ? await getNetWorthSummary(budget) : null;
      return ok({
        period: label,
        focus,
        netWorth: nw
          ? {
              saved: nw.saved,
              netWorth: nw.netWorth,
              runway: nw.runway,
              goals: nw.goals.map((g) => ({ goalId: g.goalId, name: g.name, target: g.target, funded: g.funded, plannedThisMonth: g.plannedMonthly, eta: g.eta, done: g.done })),
              trend: nw.trend,
            }
          : null,
        budget: {
          budgetId: budget.id,
          mode: budget.mode,
          strategy: budget.strategy,
          autoRebalance: budget.autoRebalance,
          plannedIncome: money(budget.plannedIncome),
          actualIncome: money0(budget.actualIncome),
          cash: budget.cash,
          unassignedDebtPayments: money0(budget.unassignedDebtPayments),
          notes: budget.notes,
          lines: budget.lines.map((l) => ({
            lineId: l.id,
            kind: l.kind,
            label: l.label,
            category: l.category,
            accountId: l.accountId,
            ...(l.kind === "savings" ? { goalId: l.goalId } : {}),
            planned: money0(l.planned),
            actual: money0(l.actual),
            remaining: money0(l.planned - l.actual),
            minimum: money(l.minimum),
            // Debt lines: actual = payoff (payments beyond new charges on the card); paid = every linked
            // payment; charged = new spending on the card this month, which paid only rebalances.
            ...(l.kind === "debt" ? { paid: money0(l.paid), charged: money0(l.charged) } : {}),
            isTarget: l.isTarget,
            balance: money(l.balance),
            balanceStart: money(l.balanceStart),
            apr: money(l.apr),
            notes: l.notes,
          })),
        },
      });
    },
  );

  server.registerTool(
    "get_balance_trends",
    {
      title: "Balance trends",
      description:
        "Month-end cash on hand, retirement and investment (401k/IRA/brokerage/crypto) balances, asset values (car, house), credit-card debt and loan balances for every tracked month — the net-worth trajectory (net = cash + retirement + assets − credit − loans). Retirement and assets are NOT spendable cash. Null means no snapshot existed by that month's end.",
      inputSchema: z.object({ months: z.number().int().min(1).max(36).default(12) }),
      annotations: READ_ONLY,
    },
    async ({ months }) => {
      const rows = await getBalanceTrends();
      return ok({
        trend: rows.slice(-months).map((r) => ({
          period: r.label,
          cash: money(r.cash),
          credit: money(r.credit),
          loans: money(r.loans),
          retirement: money0(r.retirement),
          assets: money0(r.assets),
          net: r.cash == null ? null : money0(netWorthOf(r)),
        })),
      });
    },
  );

  server.registerTool(
    "get_balance_history",
    {
      title: "Balance history",
      description:
        "Day-by-day balances and the snapshots behind them, for finding which snapshot made a day on the trends chart look wrong and confirming a fix. Up to 90 days. `daily` holds the chart's own totals and always covers every account and asset; `accountIds` narrows only `accounts` and `snapshots`. `accounts` gives, per account per day, the balance used and the `snapshotId` it came from; `carriedForward` means that day had no snapshot, so an earlier one still applies. `snapshots` lists the rows dated in the range plus any carried into it. When a date has several, `isEffective` marks the one that counts: a manual or advisor figure beats bank sync, then the latest `recordedAt`. `source` is manual, advisor, transaction (a new transaction's balance adjustment), sync, csv, statement, statement-daily, or unknown for older rows. Bank sync keeps one active row per day, so earlier readings that day are voided as superseded. `includeVoided` adds voided rows.",
      inputSchema: z.object({
        from: calendarDate.describe("First day, YYYY-MM-DD."),
        to: calendarDate.describe("Last day, YYYY-MM-DD (at most 90 days including `from`)."),
        accountIds: z.array(z.number().int()).min(1).optional().describe("Only these accounts in `accounts` and `snapshots`. Ids from `list_accounts`."),
        includeVoided: z.boolean().default(false),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, accountIds, includeVoided }) => {
      if (from > to) return fail("`from` is after `to`.");
      const span = daysBetween(from, to).length;
      if (span > MAX_HISTORY_DAYS) return fail(`That range is ${span} days; the most is ${MAX_HISTORY_DAYS}.`);
      if (accountIds) {
        const all = await getAccounts();
        const missing = accountIds.filter((id) => !all.some((a) => a.id === id));
        if (missing.length) return fail(`No account with id ${missing.join(", ")}.`, { known: all.map((a) => ({ accountId: a.id, label: a.label })) });
      }
      const h = await getBalanceHistory(from, to, { accountIds, includeVoided });
      const iso = (epoch: number | null) => (epoch == null ? null : new Date(Number(epoch) * 1000).toISOString());
      const result = ok({
        daily: h.daily.map(dailyRow),
        accounts: h.accounts.map((a) => ({ ...a, days: a.days.map((d) => ({ ...d, balance: money0(d.balance) })) })),
        snapshots: h.snapshots.map((s) => ({
          snapshotId: s.id,
          accountId: s.accountId,
          label: s.label,
          balance: money0(s.balance),
          asOf: s.asOf,
          recordedAt: iso(s.recordedEpoch),
          source: s.source ?? "unknown",
          note: s.note,
          isEffective: s.isEffective,
          voidedAt: iso(s.voidedEpoch),
          voidReason: s.voidReason,
          replacedById: s.replacedById,
        })),
      });
      const size = result.content.reduce((n, c) => n + (c.type === "text" ? c.text.length : 0), 0);
      if (size > MAX_HISTORY_CHARS) return fail("That's too much to return in one result. Ask for a shorter range, or pass `accountIds`.");
      return result;
    },
  );

  server.registerTool(
    "list_accounts",
    {
      title: "List accounts",
      description: "Every tracked account (cash and liability) with its id, masked number, label, institution and type. `active: false` means archived (paid off or closed, kept for history). Use the ids/numbers with search and write tools.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const rows = await getAccounts();
      return ok({
        accounts: rows.map((a) => ({
          accountId: a.id,
          accountNumber: a.accountNumber,
          label: a.label,
          institution: a.institution,
          type: a.accountType,
          active: a.active,
          linkedBillId: a.billId,
        })),
      });
    },
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories",
      description: "Transaction categories as configured in Settings. Only `active` ones may be assigned with `set_transaction_category`.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      const rows = await getCategoryOptionsRich();
      return ok({ categories: rows.map((c) => ({ name: c.name, active: c.active })) });
    },
  );
}
