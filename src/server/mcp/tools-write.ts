import "server-only";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { dailyRow, fail, money, money0, ok } from "./result";
import { bulkSetCategory } from "@/server/actions/categorize";
import { bulkSetStatus, updateInstance } from "@/server/actions/bills";
import { addContribution } from "@/server/actions/goals";
import { setBudgetTarget, updateBudgetLine } from "@/server/actions/budget";
import { createTransaction, updateTransaction, updateTransactionNotes } from "@/server/actions/transactions";
import { setTransactionSplits } from "@/server/actions/splits";
import { addAccountBalance, correctAccountBalance, createLiabilityAccount, updateAccount, voidAccountBalance } from "@/server/actions/accounts";
import {
  getAccounts,
  getBalanceHistory,
  getBudgetView,
  getCategoryOptionsRich,
  getGoalsWithProgress,
  getStatusConfig,
  getTransactionsPage,
} from "@/server/queries";
import { db } from "@/server/db";
import { accounts, billInstances, budgetLines, periods, transactions } from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { todayIso } from "@/server/lib/pay-schedule";
import { toNum } from "@/server/lib/money";
import { snapshotAccount, type SnapshotEdit } from "@/server/lib/balance-ledger";
import { ACCOUNT_TYPES, BALANCE_SOURCES, LIABILITY_ACCOUNT_TYPES } from "@/constants/enums";
import { getAdvisorProfile, saveAdvisorProfile } from "./advisor-context";

// Every write here is additive or a status/label flip the UI can undo. Deletes, imports,
// merges and rule edits stay in the app on purpose — an advisor should never be one
// misread sentence away from destroying data.
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("ISO date YYYY-MM-DD.");

type SnapshotRow = Extract<SnapshotEdit, { ok: true }>["before"];
const snapshotView = (r: SnapshotRow) => ({
  snapshotId: r.id,
  balance: money0(r.balance),
  creditLimit: money(r.creditLimit),
  apr: money(r.apr),
  minPayment: money(r.minPayment),
  source: r.source ?? "unknown",
  note: r.note,
  voided: r.voidedAt != null,
  voidReason: r.voidReason,
  replacedById: r.replacedById,
});

// Runs a snapshot edit and reports it with that date's chart totals on either side.
async function editSnapshot(snapshotId: number, edit: () => Promise<SnapshotEdit>) {
  const account = await snapshotAccount(snapshotId);
  if (!account) return fail(`No balance snapshot with id ${snapshotId}.`, { hint: "Snapshot ids come from get_balance_history." });
  const totals = async () => dailyRow((await getBalanceHistory(account.asOf, account.asOf)).daily[0]);
  const dailyBefore = await totals();
  const res = await edit();
  if (!res.ok) return fail(res.error, res.extra);
  return ok({
    accountId: account.accountId,
    account: account.label ?? account.accountNumber,
    asOf: account.asOf,
    before: snapshotView(res.before),
    after: snapshotView(res.after),
    ...(res.replacement ? { replacement: snapshotView(res.replacement) } : {}),
    dailyBefore,
    dailyAfter: await totals(),
  });
}

export function registerWriteTools(server: McpServer) {
  server.registerTool(
    "set_transaction_category",
    {
      title: "Categorize transactions",
      description:
        "Assign a category to one or more transactions (clears any auto-rule stamp — this is a manual override). Category must be an active name from `list_categories`. Returns before/after so the change can be confirmed. Ask the user before calling.",
      inputSchema: z.object({
        transactionIds: z.array(z.number().int()).min(1).max(500),
        category: z.string().min(1),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ transactionIds, category }) => {
      const categories = await getCategoryOptionsRich();
      const match = categories.find((c) => c.name.toLowerCase() === category.toLowerCase());
      if (!match) return fail(`Unknown category "${category}".`, { known: categories.filter((c) => c.active).map((c) => c.name) });
      if (!match.active) return fail(`Category "${match.name}" is disabled in Settings.`);

      const before = await db
        .select({ id: transactions.id, description: transactions.description, category: transactions.category })
        .from(transactions)
        .where(inArray(transactions.id, transactionIds));
      const missing = transactionIds.filter((id) => !before.some((b) => b.id === id));
      if (missing.length) return fail(`No transaction with id ${missing.join(", ")}.`);

      const changed = await bulkSetCategory(transactionIds, match.name);
      return ok({
        changed,
        category: match.name,
        transactions: before.map((b) => ({ transactionId: b.id, description: b.description, previousCategory: b.category })),
      });
    },
  );

  server.registerTool(
    "split_transaction",
    {
      title: "Split a transaction across categories",
      description:
        "File parts of one transaction under other categories (e.g. $40 of a $100 Target run as Household). `parts` are carved off; the transaction's own category keeps the rest, so the parts must add up to LESS than the amount. Replaces any existing split; an empty `parts` removes it. Categories must be active names from `list_categories`. Not for cash withdrawals — those are explained by offsetting purchases. Ask the user before calling.",
      inputSchema: z.object({
        transactionId: z.number().int(),
        parts: z
          .array(z.object({ category: z.string().min(1), amount: z.number().positive() }))
          .max(20),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ transactionId, parts }) => {
      const categories = await getCategoryOptionsRich();
      const resolved: { category: string; amount: number }[] = [];
      for (const p of parts) {
        const match = categories.find((c) => c.name.toLowerCase() === p.category.toLowerCase());
        if (!match) return fail(`Unknown category "${p.category}".`, { known: categories.filter((c) => c.active).map((c) => c.name) });
        if (!match.active) return fail(`Category "${match.name}" is disabled in Settings.`);
        resolved.push({ category: match.name, amount: p.amount });
      }
      const [txn] = await db
        .select({ id: transactions.id, description: transactions.description, amount: transactions.amount, category: transactions.category })
        .from(transactions)
        .where(eq(transactions.id, transactionId))
        .limit(1);
      if (!txn) return fail(`No transaction with id ${transactionId}.`);

      const res = await setTransactionSplits(transactionId, resolved, { path: "/transactions" });
      if (!res.ok) return fail(res.error);
      const splitTotal = resolved.reduce((s, p) => s + p.amount, 0);
      return ok({
        transactionId,
        description: txn.description,
        amount: money0(txn.amount),
        stays: { category: txn.category, amount: money0((toNum(txn.amount) ?? 0) - splitTotal) },
        parts: resolved.map((p) => ({ category: p.category, amount: money0(p.amount) })),
      });
    },
  );

  server.registerTool(
    "set_bill_status",
    {
      title: "Set bill status",
      description:
        "Change the status of one or more bill instances for a month (e.g. mark 'Paid/Purchased', 'Autopay', 'Skipped'). Status must be a configured name — `list_bills` returns them with whether each counts as settled. Ask the user before calling.",
      inputSchema: z.object({
        instanceIds: z.array(z.number().int()).min(1).max(50),
        status: z.string().min(1),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ instanceIds, status }) => {
      const statuses = await getStatusConfig();
      const match = statuses.find((s) => s.name.toLowerCase() === status.toLowerCase());
      if (!match) return fail(`Unknown status "${status}".`, { known: statuses.map((s) => s.name) });

      const before = await db
        .select({ id: billInstances.id, name: billInstances.name, amount: billInstances.amount, status: billInstances.status })
        .from(billInstances)
        .where(inArray(billInstances.id, instanceIds));
      const missing = instanceIds.filter((id) => !before.some((b) => b.id === id));
      if (missing.length) return fail(`No bill instance with id ${missing.join(", ")}.`);

      const changed = await bulkSetStatus(instanceIds, match.name, "/settings/bills");
      return ok({
        changed,
        status: match.name,
        settled: match.isSettled,
        bills: before.map((b) => ({ instanceId: b.id, name: b.name, amount: money0(b.amount), previousStatus: b.status })),
      });
    },
  );

  server.registerTool(
    "set_bill_amount",
    {
      title: "Set bill amount",
      description:
        "Change the amount of one bill in one month (e.g. a utility bill that came in higher than planned). Only that month's instance changes: other months, its status and its linked payments stay as they are. `instanceId` comes from `list_bills`. Returns before/after. Ask the user before calling.",
      inputSchema: z.object({
        instanceId: z.number().int(),
        amount: z
          .number()
          .min(0)
          .max(99_999_999.99)
          .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-4, "Use at most two decimal places.")
          .describe("New amount in dollars, e.g. 120.5."),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ instanceId, amount }) => {
      const read = async () =>
        (
          await db
            .select({
              instanceId: billInstances.id,
              name: billInstances.name,
              period: periods.label,
              amount: billInstances.amount,
              status: billInstances.status,
            })
            .from(billInstances)
            .innerJoin(periods, eq(periods.id, billInstances.periodId))
            .where(eq(billInstances.id, instanceId))
            .limit(1)
        )[0];
      const before = await read();
      if (!before) return fail(`No bill instance with id ${instanceId}.`, { hint: "Instance ids come from list_bills." });

      await updateInstance(instanceId, { amount }, "/settings/bills");
      const after = await read();
      return ok({
        before: { ...before, amount: money(before.amount) },
        after: { ...after, amount: money(after.amount) },
      });
    },
  );

  server.registerTool(
    "add_goal_contribution",
    {
      title: "Add goal contribution",
      description:
        "Record money set aside toward a savings goal (a ledger entry — it does not move real money). Use a negative amount to record a withdrawal from the goal. Ask the user before calling.",
      inputSchema: z.object({
        goalId: z.number().int(),
        amount: z.number().refine((n) => n !== 0, "Amount can't be zero."),
        date: isoDate.optional().describe("Defaults to today."),
        note: z.string().max(255).optional(),
      }),
      annotations: WRITE,
    },
    async ({ goalId, amount, date, note }) => {
      const goals = await getGoalsWithProgress();
      const goal = goals.find((g) => g.id === goalId);
      if (!goal) return fail(`No goal with id ${goalId}.`, { known: goals.map((g) => ({ goalId: g.id, name: g.name })) });
      await addContribution(goalId, amount, date ?? todayIso(), note ?? null);
      const after = (await getGoalsWithProgress()).find((g) => g.id === goalId);
      return ok({
        goal: goal.name,
        contribution: money0(amount),
        fundedBefore: money0(goal.funded),
        fundedAfter: money0(after?.funded ?? goal.funded + amount),
        target: money0(goal.targetAmount),
      });
    },
  );

  server.registerTool(
    "update_budget_line",
    {
      title: "Update budget line",
      description:
        "Change the planned amount (and/or notes) on one budget line. Line ids come from `get_budget`. If the budget has auto-rebalance on, the app may redistribute other lines. Ask the user before calling.",
      inputSchema: z.object({
        lineId: z.number().int(),
        planned: z.number().min(0).optional(),
        notes: z.string().max(500).nullable().optional(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ lineId, planned, notes }) => {
      if (planned === undefined && notes === undefined) return fail("Nothing to change: pass `planned` and/or `notes`.");
      const [before] = await db
        .select({ id: budgetLines.id, label: budgetLines.label, planned: budgetLines.planned, budgetId: budgetLines.budgetId })
        .from(budgetLines)
        .where(eq(budgetLines.id, lineId))
        .limit(1);
      if (!before) return fail(`No budget line with id ${lineId}.`);
      const res = await updateBudgetLine(lineId, { planned, notes });
      if (!res.ok) return fail(res.error ?? "Update rejected.");
      return ok({ lineId, label: before.label, plannedBefore: money0(before.planned), plannedAfter: planned ?? money0(before.planned) });
    },
  );

  server.registerTool(
    "set_debt_target",
    {
      title: "Set debt payoff target",
      description:
        "Make one line the budget's target — the line that absorbs the leftover: a debt under the debt_payoff focus (the snowball/avalanche focus), or the open-ended savings line (Invest) under net_worth. Ask the user before calling.",
      inputSchema: z.object({
        period: z.string().regex(/^\d{4}-\d{1,2}$/).describe("Budget month YYYY-MM."),
        lineId: z.number().int(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ period, lineId }) => {
      const view = await getBudgetView(period);
      if (!view) return fail(`No budget for ${period}.`);
      const line = view.lines.find((l) => l.id === lineId);
      if (!line) return fail(`Budget ${period} has no line ${lineId}.`, { debtLines: view.lines.filter((l) => l.kind === "debt").map((l) => ({ lineId: l.id, label: l.label })) });
      const res = await setBudgetTarget(view.id, lineId);
      if (!res.ok) return fail(res.error ?? "Update rejected.");
      return ok({ period, target: line.label, previousTarget: view.lines.find((l) => l.isTarget)?.label ?? null });
    },
  );

  server.registerTool(
    "create_transaction",
    {
      title: "Record a transaction",
      description:
        "Add a manual transaction (cash purchase, something a statement missed). Debit = money out, Credit = money in. `accountNumber` is the masked number from `list_accounts`; with `adjustBalance` the account's running balance moves too. Exact duplicates (same account/date/amount/description) are ignored. Ask the user before calling.",
      inputSchema: z.object({
        date: isoDate,
        description: z.string().min(1).max(512),
        amount: z.number().positive().describe("Magnitude in dollars; sign comes from `direction`."),
        direction: z.enum(["Debit", "Credit"]),
        accountNumber: z.string().optional(),
        category: z.string().optional(),
        notes: z.string().max(1000).optional(),
        pending: z
          .boolean()
          .default(false)
          .describe("Not posted by the bank yet (card hold, tip still settling). The next statement import offers to merge the posted row into it instead of duplicating it."),
        adjustBalance: z.boolean().default(false),
      }),
      annotations: WRITE,
    },
    async (input) => {
      if (input.accountNumber) {
        const accounts = await getAccounts();
        if (!accounts.some((a) => a.accountNumber === input.accountNumber))
          return fail(`No account with number "${input.accountNumber}".`, { known: accounts.map((a) => ({ accountNumber: a.accountNumber, label: a.label })) });
      }
      if (input.category) {
        const categories = await getCategoryOptionsRich();
        const match = categories.find((c) => c.name.toLowerCase() === input.category!.toLowerCase());
        if (!match || !match.active) return fail(`Unknown or disabled category "${input.category}".`);
        input.category = match.name;
      }
      const created = await createTransaction(
        null,
        {
          txnDate: input.date,
          description: input.description,
          amount: input.amount,
          direction: input.direction,
          accountNumber: input.accountNumber ?? null,
          category: input.category ?? null,
          notes: input.notes ?? null,
          pending: input.pending,
          adjustBalance: input.adjustBalance,
        },
        "/transactions",
      );
      // The insert is an upsert keyed by a dedup hash, so read the row back rather than
      // guessing whether it was new.
      const page = await getTransactionsPage({ search: input.description, periodLabels: [input.date.slice(0, 7)], pageSize: 5 });
      const row = page.rows.find((r) => r.txnDate === input.date && toNum(r.amount) === input.amount && r.direction === input.direction);
      return ok({
        recorded: true,
        transactionId: created.transactionId ?? row?.id ?? null,
        date: input.date,
        description: input.description,
        amount: money0(input.amount),
        direction: input.direction,
        category: input.category ?? created.rules?.category ?? null,
        account: input.accountNumber ?? null,
        // Saved rules run on manual rows too: a category when none was given, and a bill link
        // (which marks that month's bill paid) once the row is posted.
        appliedByRules: created.rules ?? null,
      });
    },
  );

  server.registerTool(
    "record_account_balance",
    {
      title: "Record account balance",
      description:
        "Add a dated balance snapshot for an account (cash: balance on hand; credit/loan: balance OWED, optionally with credit limit, APR and minimum payment). Snapshots are append-only history; the newest one on or before a date is what every report uses. Ask the user before calling.",
      inputSchema: z.object({
        accountId: z.number().int(),
        balance: z.number().min(0),
        asOf: isoDate.optional().describe("Defaults to today."),
        note: z.string().max(255).optional(),
        creditLimit: z.number().min(0).optional(),
        apr: z.number().min(0).max(100).optional().describe("Percent, e.g. 29.99."),
        minPayment: z.number().min(0).optional(),
      }),
      annotations: WRITE,
    },
    async ({ accountId, balance, asOf, note, creditLimit, apr, minPayment }) => {
      const accounts = await getAccounts();
      const account = accounts.find((a) => a.id === accountId);
      if (!account) return fail(`No account with id ${accountId}.`, { known: accounts.map((a) => ({ accountId: a.id, label: a.label, type: a.accountType })) });
      await addAccountBalance(accountId, balance, asOf ?? todayIso(), note ?? null, creditLimit ?? null, apr ?? null, minPayment ?? null, BALANCE_SOURCES.advisor);
      return ok({
        recorded: true,
        account: account.label ?? account.accountNumber,
        type: account.accountType,
        balance: money0(balance),
        asOf: asOf ?? todayIso(),
        creditLimit: creditLimit ?? null,
        apr: apr ?? null,
        minPayment: minPayment ?? null,
      });
    },
  );

  server.registerTool(
    "correct_balance_snapshot",
    {
      title: "Correct a balance snapshot",
      description:
        "Fix a wrong balance snapshot. The old row is voided (kept, never deleted) and a replacement with the same account, date, credit limit, APR and minimum payment is added and linked to it. Get `snapshotId` and its current balance from `get_balance_history`; pass that balance as `expectedBalance`, and nothing changes if it no longer matches or the row is already voided. The correction outranks bank sync, and sync and imports leave that account and date alone afterwards. Later days that carried the old balance forward change too. Returns the snapshot and that date's daily totals before and after. Ask the user before calling.",
      inputSchema: z.object({
        snapshotId: z.number().int(),
        expectedBalance: z.number().describe("The balance the snapshot holds now."),
        newBalance: z.number().describe("The right balance (credit/loan: amount OWED)."),
        reason: z.string().trim().min(1).max(240),
      }),
      annotations: WRITE,
    },
    async ({ snapshotId, expectedBalance, newBalance, reason }) =>
      editSnapshot(snapshotId, () => correctAccountBalance(snapshotId, expectedBalance, newBalance, reason)),
  );

  server.registerTool(
    "void_balance_snapshot",
    {
      title: "Void or restore a balance snapshot",
      description:
        "Take a balance snapshot out of every figure without deleting it (a duplicate, or a reading that should never have been recorded). The account then uses that date's next-best snapshot, or carries the previous one forward. `undo: true` restores a voided row; if it was replaced by a correction that is still active, void the correction first. While a date has a voided snapshot, bank sync and imports won't record that account's balance for it, so voiding today's pauses its sync balance until tomorrow. Pass the snapshot's balance as `expectedBalance`; nothing changes if it doesn't match. Returns the snapshot and that date's daily totals before and after. Ask the user before calling.",
      inputSchema: z.object({
        snapshotId: z.number().int(),
        expectedBalance: z.number().describe("The balance the snapshot holds."),
        reason: z.string().trim().min(1).max(255),
        undo: z.boolean().default(false),
      }),
      annotations: WRITE,
    },
    async ({ snapshotId, expectedBalance, reason, undo }) =>
      editSnapshot(snapshotId, () => voidAccountBalance(snapshotId, expectedBalance, reason, undo)),
  );

  server.registerTool(
    "update_transaction",
    {
      title: "Edit a transaction",
      description:
        "Edit one transaction in place: its note, description, date, amount, direction or account. Pass only the fields to change; everything else is kept. `notes: null` (or an empty string) clears the note. Category changes go through `set_transaction_category`, splits through `split_transaction`. `pending` is ignored for bank-synced rows (the bank owns it). Returns before → after. Ask the user before calling.",
      inputSchema: z.object({
        transactionId: z.number().int(),
        notes: z.string().max(1000).nullable().optional(),
        description: z.string().min(1).max(512).optional(),
        date: isoDate.optional(),
        amount: z.number().positive().optional().describe("Magnitude in dollars; sign comes from `direction`."),
        direction: z.enum(["Debit", "Credit"]).optional(),
        accountNumber: z.string().nullable().optional().describe("Masked number from `list_accounts`; null detaches the account."),
        pending: z.boolean().optional(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ transactionId, ...patch }) => {
      const [before] = await db
        .select({
          id: transactions.id,
          txnDate: transactions.txnDate,
          description: transactions.description,
          amount: transactions.amount,
          direction: transactions.direction,
          category: transactions.category,
          notes: transactions.notes,
          pending: transactions.pending,
          externalId: transactions.externalId,
          accountNumber: accounts.accountNumber,
        })
        .from(transactions)
        .leftJoin(accounts, eq(accounts.id, transactions.accountId))
        .where(eq(transactions.id, transactionId))
        .limit(1);
      if (!before) return fail(`No transaction with id ${transactionId}.`);

      const changes = Object.entries(patch).filter(([, v]) => v !== undefined);
      if (!changes.length)
        return fail("Nothing to change: pass at least one of notes, description, date, amount, direction, accountNumber, pending.");
      if (patch.accountNumber) {
        const all = await getAccounts();
        if (!all.some((a) => a.accountNumber === patch.accountNumber))
          return fail(`No account with number "${patch.accountNumber}".`, { known: all.map((a) => ({ accountNumber: a.accountNumber, label: a.label })) });
      }

      const snapshot = (r: typeof before) => ({
        date: r.txnDate,
        description: r.description,
        amount: money0(r.amount),
        direction: r.direction,
        account: r.accountNumber ?? null,
        notes: r.notes ?? null,
        pending: r.pending,
      });

      if (changes.length === 1 && patch.notes !== undefined) {
        // A note alone: the light path the table uses, no re-hash or reconcile.
        await updateTransactionNotes(transactionId, patch.notes, "/transactions");
      } else {
        const res = await updateTransaction(
          transactionId,
          {
            txnDate: patch.date ?? String(before.txnDate),
            description: patch.description ?? before.description,
            amount: patch.amount ?? toNum(before.amount) ?? 0,
            direction: patch.direction ?? before.direction ?? "Debit",
            accountNumber: patch.accountNumber !== undefined ? patch.accountNumber : before.accountNumber,
            category: before.category,
            // updateTransaction clears the note when it's omitted, so always send it back.
            notes: patch.notes !== undefined ? patch.notes : before.notes,
            ...(patch.pending !== undefined ? { pending: patch.pending } : {}),
          },
          "/transactions",
        );
        if (!res.ok) return fail(res.error);
      }

      const [after] = await db
        .select({
          id: transactions.id,
          txnDate: transactions.txnDate,
          description: transactions.description,
          amount: transactions.amount,
          direction: transactions.direction,
          category: transactions.category,
          notes: transactions.notes,
          pending: transactions.pending,
          externalId: transactions.externalId,
          accountNumber: accounts.accountNumber,
        })
        .from(transactions)
        .leftJoin(accounts, eq(accounts.id, transactions.accountId))
        .where(eq(transactions.id, transactionId))
        .limit(1);
      return ok({
        transactionId,
        before: snapshot(before),
        after: after ? snapshot(after) : null,
        ...(patch.pending !== undefined && before.externalId ? { note: "Bank-synced row: the pending flag was left to the bank." } : {}),
      });
    },
  );

  server.registerTool(
    "create_debt_account",
    {
      title: "Add a debt (credit card or loan)",
      description:
        "Create a new liability account — a credit card or loan you want tracked on /debts, in net worth and in payoff plans. Optionally record its opening balance snapshot (amount OWED) with APR, minimum payment and credit limit in the same call. A bill with the exact same name that isn't tied to another account is linked automatically, so its payments attribute to this debt. Refuses a name an existing liability already uses — edit that one with `update_account` / `record_account_balance` instead. Ask the user before calling.",
      inputSchema: z.object({
        name: z.string().min(1).max(64).describe("Display name, e.g. 'Card A' or 'Car loan'."),
        type: z.enum(["Credit", "Loan"]),
        institution: z.string().max(64).optional(),
        balance: z.number().min(0).optional().describe("Current amount owed. Omit to add the account without a balance yet."),
        asOf: isoDate.optional().describe("Date of the opening balance. Defaults to today."),
        apr: z.number().min(0).max(100).optional().describe("Percent, e.g. 29.99."),
        minPayment: z.number().min(0).optional(),
        creditLimit: z.number().min(0).optional().describe("Credit cards only."),
        originalPrincipal: z.number().min(0).optional().describe("Starting loan balance, for payoff progress."),
        openedOn: isoDate.optional(),
        notes: z.string().max(1000).optional(),
      }),
      annotations: WRITE,
    },
    async (input) => {
      const name = input.name.trim();
      const existing = (await getAccounts()).filter((a) => LIABILITY_ACCOUNT_TYPES.includes(a.accountType ?? ""));
      const clash = existing.find((a) => (a.label ?? "").toLowerCase() === name.toLowerCase());
      if (clash)
        return fail(`A ${clash.accountType} account named "${clash.label}" already exists (id ${clash.id}${clash.active ? "" : ", archived"}).`, {
          existing: existing.map((a) => ({ accountId: a.id, label: a.label, type: a.accountType, active: a.active })),
        });
      if (input.balance === undefined && (input.apr !== undefined || input.minPayment !== undefined || input.creditLimit !== undefined))
        return fail("APR, minimum payment and credit limit are recorded on a balance snapshot: pass `balance` too.");

      const res = await createLiabilityAccount(name, input.type);
      if (!res.ok || res.id == null) return fail(res.error ?? "Couldn't create the account.");
      const id = res.id;

      if (input.institution || input.originalPrincipal !== undefined || input.openedOn || input.notes) {
        await updateAccount(id, {
          institution: input.institution ?? undefined,
          originalPrincipal: input.originalPrincipal,
          openedOn: input.openedOn,
          notes: input.notes,
        });
      }
      const asOf = input.asOf ?? todayIso();
      if (input.balance !== undefined) {
        await addAccountBalance(id, input.balance, asOf, "Opening balance", input.creditLimit ?? null, input.apr ?? null, input.minPayment ?? null, BALANCE_SOURCES.advisor);
      }

      const [row] = await db.select().from(accounts).where(eq(accounts.id, id)).limit(1);
      return ok({
        created: true,
        accountId: id,
        accountNumber: row?.accountNumber ?? null,
        label: name,
        type: input.type,
        institution: row?.institution ?? null,
        linkedBillId: row?.billId ?? null,
        openingBalance:
          input.balance !== undefined
            ? { balance: money0(input.balance), asOf, apr: input.apr ?? null, minPayment: input.minPayment ?? null, creditLimit: input.creditLimit ?? null }
            : null,
        hint: input.balance === undefined ? "No balance yet — add one with record_account_balance." : undefined,
      });
    },
  );

  server.registerTool(
    "update_account",
    {
      title: "Edit an account",
      description:
        "Edit an account's details: label, institution, type, and for debts the original principal, opened date and notes. `active: false` archives it (paid off or closed — kept for history, hidden from current totals); `active: true` restores it. Pass only the fields to change; null clears a field. Balances, APR, minimums and limits are dated snapshots — use `record_account_balance` for those. Ask the user before calling.",
      inputSchema: z.object({
        accountId: z.number().int(),
        label: z.string().max(64).nullable().optional(),
        institution: z.string().max(64).nullable().optional(),
        type: z.enum(ACCOUNT_TYPES).optional(),
        originalPrincipal: z.number().min(0).nullable().optional(),
        openedOn: isoDate.nullable().optional(),
        notes: z.string().max(1000).nullable().optional(),
        active: z.boolean().optional(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async ({ accountId, type, ...rest }) => {
      const read = async () => (await db.select().from(accounts).where(eq(accounts.id, accountId)).limit(1))[0];
      const before = await read();
      if (!before) {
        const all = await getAccounts();
        return fail(`No account with id ${accountId}.`, { known: all.map((a) => ({ accountId: a.id, label: a.label, type: a.accountType })) });
      }
      const patch = { ...rest, ...(type !== undefined ? { accountType: type } : {}) };
      if (!Object.values(patch).some((v) => v !== undefined))
        return fail("Nothing to change: pass at least one of label, institution, type, originalPrincipal, openedOn, notes, active.");
      await updateAccount(accountId, patch);
      const after = await read();
      const view = (a: typeof before) => ({
        label: a.label,
        institution: a.institution,
        type: a.accountType,
        originalPrincipal: money(a.originalPrincipal),
        openedOn: a.openedOn,
        notes: a.notes,
        active: a.active,
      });
      return ok({ accountId, accountNumber: before.accountNumber, before: view(before), after: after ? view(after) : null });
    },
  );
  server.registerTool(
    "update_advisor_profile",
    {
      title: "Update the advisor profile",
      description:
        "Rewrite parts of the standing profile get_advisor_context returns (who the user is, the plan in motion, data caveats, how to advise). Each list you pass REPLACES that list — send the full new list, not just additions; omitted fields are kept. updatedOn is set to today. Keep bullets short and factual. Show the user the before → after and ask before calling.",
      inputSchema: z.object({
        name: z.string().max(60).optional(),
        situation: z.array(z.string().min(1).max(400)).max(30).optional(),
        plan: z.array(z.string().min(1).max(400)).max(30).optional(),
        dataCaveats: z.array(z.string().min(1).max(400)).max(30).optional(),
        advisorStyle: z.array(z.string().min(1).max(400)).max(30).optional(),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (patch) => {
      const before = await getAdvisorProfile();
      const after = await saveAdvisorProfile({
        name: patch.name ?? before.name,
        updatedOn: todayIso(),
        situation: patch.situation ?? before.situation,
        plan: patch.plan ?? before.plan,
        dataCaveats: patch.dataCaveats ?? before.dataCaveats,
        advisorStyle: patch.advisorStyle ?? before.advisorStyle,
      });
      return ok({ before, after });
    },
  );
}
