import Link from "next/link";
import { Card, EmptyState, Glyph, Icon, Money, PageHeader, StatTile, buttonClass } from "@/components/ds";
import { SetupNotice } from "@/components/SetupNotice";
import { AccountCard } from "@/components/accounts/AccountCard";
import { getStatementsByAccount } from "@/server/documents";
import { AddAccount } from "@/components/accounts/AddAccount";
import { AddAsset } from "@/components/accounts/AddAsset";
import { ArchivedSection } from "@/components/accounts/ArchiveAccount";
import { MergeAccounts } from "@/components/accounts/MergeAccounts";
import { MoveBalances } from "@/components/accounts/MoveBalances";
import { AssetCard } from "@/components/accounts/AssetCard";
import { SyncNowButton } from "@/components/accounts/SyncNowButton";
import { accountGlyph, accountMaskLine } from "@/components/accounts/account-glyph";
import { CASH_ACCOUNT_TYPES, LIABILITY_ACCOUNT_TYPES, RETIREMENT_ACCOUNT_TYPES } from "@/constants/enums";
import { relativeTime } from "@/lib/sync-format";
import { formatMoney, toNum } from "@/server/lib/money";
import { todayIso } from "@/server/lib/pay-schedule";
import { getAccountAliases } from "@/server/lib/account-aliases";
import {
  getAccounts,
  getAccountBalances,
  getAccountUsageCounts,
  getAccountLastTxnDates, getAccountSyncInfo, getAssets, getInvestmentHoldings, getInvestmentTrades } from "@/server/queries";

export const dynamic = "force-dynamic";

const wholeUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export default async function AccountsPage() {
  let assets, accounts, balances, usage, lastTxn, syncInfo, holdings, trades, aliases, statements;
  try {
    [assets, accounts, balances, usage, lastTxn, syncInfo, holdings, trades, aliases, statements] = await Promise.all([
      getAssets(),
      getAccounts(),
      getAccountBalances(),
      getAccountUsageCounts(),
      getAccountLastTxnDates(),
      getAccountSyncInfo(),
      getInvestmentHoldings(),
      getInvestmentTrades(),
      getAccountAliases(),
      getStatementsByAccount(),
    ]);
  } catch (e) {
    return <SetupNotice error={e} />;
  }

  const byAccount = new Map<
    number,
    {
      id: number;
      balance: string;
      creditLimit: string | null;
      apr: string | null;
      minPayment: string | null;
      asOf: string;
      note: string | null;
      source: string | null;
    }[]
  >();
  for (const b of balances) {
    const list = byAccount.get(b.accountId) ?? [];
    list.push({
      id: b.id,
      balance: b.balance,
      creditLimit: b.creditLimit,
      apr: b.apr,
      minPayment: b.minPayment,
      asOf: b.asOf,
      note: b.note,
      source: b.source,
    });
    byAccount.set(b.accountId, list);
  }
  const usageMap = new Map(usage.map((u) => [u.accountId, Number(u.c)]));

  // Ledgers are newest-first, so [0] is the latest snapshot; one on or before a date is the
  // balance as of that date (null when nothing was recorded by then).
  const balanceAsOf = (id: number, date?: string): number | null => {
    const row = (byAccount.get(id) ?? []).find((b) => !date || b.asOf <= date);
    return row ? toNum(row.balance) : null;
  };

  const isLiability = (t: string | null) => LIABILITY_ACCOUNT_TYPES.includes(t ?? "");
  // Archived accounts (active = false) keep their history and still count toward the KPIs below —
  // a closed account's last balance is part of the record — but they leave the section lists and
  // sit in the collapsed Archived card at the bottom.
  const archived = accounts.filter((a) => !a.active);
  const listed = (list: typeof accounts) => list.filter((a) => a.active);
  const cashAccounts = accounts.filter((a) => CASH_ACCOUNT_TYPES.includes(a.accountType ?? ""));
  // Non-cash, non-liability accounts (Other / no type yet) still get a full card here.
  const isRetirement = (t: string | null) => RETIREMENT_ACCOUNT_TYPES.includes(t ?? "");
  const retirementAccounts = accounts.filter((a) => isRetirement(a.accountType));
  const otherAccounts = accounts.filter(
    (a) => !CASH_ACCOUNT_TYPES.includes(a.accountType ?? "") && !isLiability(a.accountType) && !isRetirement(a.accountType),
  );
  const creditAccounts = accounts.filter((a) => a.accountType === "Credit");
  const loanAccounts = accounts.filter((a) => a.accountType === "Loan");

  // KPIs, summed the way the dashboard sums them: cash = every cash-type account (wallet
  // included); owed = card balances + loan balances (a loan can't be owed below zero).
  const cashAt = (date?: string) => cashAccounts.reduce((s, a) => s + (balanceAsOf(a.id, date) ?? 0), 0);
  const owedAt = (date?: string) =>
    creditAccounts.reduce((s, a) => s + (balanceAsOf(a.id, date) ?? 0), 0) +
    loanAccounts.reduce((s, a) => s + Math.max(0, balanceAsOf(a.id, date) ?? 0), 0);
  // Owned but not spendable: 401(k)/IRA balances and assets (car, house) at their latest value.
  // Both add to net worth; neither is cash on hand.
  const retirementAt = (date?: string) => retirementAccounts.reduce((s, a) => s + (balanceAsOf(a.id, date) ?? 0), 0);
  const assetValueAsOf = (a: (typeof assets)[number], date?: string) =>
    toNum(a.values.find((v) => !date || v.asOf <= date)?.value ?? null);
  const assetsAt = (date?: string) => assets.reduce((s, a) => s + (assetValueAsOf(a, date) ?? 0), 0);
  const netAt = (date?: string) => cashAt(date) + retirementAt(date) + assetsAt(date) - owedAt(date);
  // Archived assets (sold, written off) count toward net worth like archived accounts do — by their
  // last recorded value, usually $0 — but leave the Assets list for the Archived card.
  const activeAssets = assets.filter((a) => a.active);
  const archivedAssets = assets.filter((a) => !a.active);
  const activeAssetsTotal = activeAssets.reduce((s, a) => s + (assetValueAsOf(a) ?? 0), 0);
  const assetRow = (a: (typeof assets)[number]) => (
    <AssetCard
      key={a.id}
      archived={!a.active}
      asset={{
        id: a.id,
        name: a.name,
        kind: a.kind,
        purchasePrice: a.purchasePrice,
        acquiredOn: a.acquiredOn,
        notes: a.notes,
        values: a.values.map((v) => ({ id: v.id, value: v.value, asOf: v.asOf, note: v.note })),
      }}
    />
  );
  const cashOnHand = cashAt();
  const owed = owedAt();
  const retirementTotal = retirementAt();
  const assetsTotal = assetsAt();
  const netWorth = netAt();

  // Net worth 30 days ago — only when every account counted today already had a balance then,
  // so an account that started being tracked recently doesn't read as a jump.
  const then = new Date(Date.parse(todayIso()) - 30 * 86_400_000).toISOString().slice(0, 10);
  const counted = [...cashAccounts, ...retirementAccounts, ...creditAccounts, ...loanAccounts].filter((a) => balanceAsOf(a.id) != null);
  const comparable =
    counted.length > 0 &&
    counted.every((a) => balanceAsOf(a.id, then) != null) &&
    assets.every((a) => a.values.length === 0 || assetValueAsOf(a, then) != null);
  const netDelta = comparable ? netWorth - netAt(then) : null;

  const syncFor = (id: number) => {
    const s = syncInfo.get(id);
    return s
      ? {
          provider: s.provider,
          enabled: s.enabled,
          lastSyncedAt: s.lastSyncedAt?.toISOString() ?? null,
          enrollmentStatus: s.enrollmentStatus,
        }
      : null;
  };
  const canSync = [...syncInfo.values()].some((s) => s.enabled && s.enrollmentStatus === "active");

  const card = (a: (typeof accounts)[number]) => (
    <AccountCard
      key={a.id}
      archived={!a.active}
      account={{
        id: a.id,
        accountNumber: a.accountNumber,
        label: a.label,
        institution: a.institution,
        accountType: a.accountType,
        originalPrincipal: a.originalPrincipal,
        openedOn: a.openedOn,
      }}
      balances={byAccount.get(a.id) ?? []}
      txnCount={usageMap.get(a.id) ?? 0}
      lastTxn={lastTxn.get(a.id) ?? null}
      sync={syncFor(a.id)}
      holdings={holdings.filter((h) => h.accountId === a.id)}
      trades={trades.filter((t) => t.accountId === a.id)}
      formerNumbers={aliases.get(a.id)}
      statements={statements.get(a.id)}
    />
  );

  // Cards and loans are edited on Debts (their one home), so here they're read-only rows that
  // link there — listed so the ledger is whole and the KPIs above add up on screen.
  const liabilityRow = (a: (typeof accounts)[number]) => {
    const list = byAccount.get(a.id) ?? [];
    const bal = balanceAsOf(a.id);
    // Limit / APR change rarely: the freshest non-null value wins (as on Debts).
    const limit = toNum(list.find((b) => b.creditLimit != null)?.creditLimit ?? null);
    const apr = list.find((b) => b.apr != null)?.apr ?? null;
    const s = syncFor(a.id);
    const g = accountGlyph(a.accountType);
    return (
      <Link key={a.id} href="/debts" className="mp-listrow mp-listrow--button">
        <Glyph icon={g.icon} color={g.color} />
        <span className="mp-listrow__main">
          <span className="mp-listrow__title">{a.label || a.institution || `••${a.accountNumber}`}</span>
          <span className="mp-listrow__sub truncate">
            {accountMaskLine(a)}
            {s && s.enabled && s.enrollmentStatus === "active" && ` · synced ${relativeTime(s.lastSyncedAt)}`}
            {!a.active && " · archived"}
            {aliases.get(a.id)?.length ? ` · formerly ${aliases.get(a.id)!.map((n) => `··${n.slice(-4)}`).join(", ")}` : ""}
          </span>
        </span>
        <span className="mp-listrow__end">
          {bal != null ? <Money value={bal} kind="owed" /> : <span className="text-fg-3">—</span>}
          {a.accountType === "Credit" && limit != null ? (
            <span className="mp-listrow__sub">of {formatMoney(limit)} limit</span>
          ) : apr != null ? (
            <span className="mp-listrow__sub">{apr}% APR</span>
          ) : null}
        </span>
      </Link>
    );
  };
  const onDebts = (
    <Link href="/debts" className={buttonClass({ variant: "ghost", size: "sm" })}>
      Manage on Debts
      <Icon name="chevron-right" size={15} />
    </Link>
  );
  const count = (n: number) => `${n} account${n === 1 ? "" : "s"}`;
  // The account pickers in the Move and Merge dialogs.
  const choices = accounts.map((a) => ({
    id: a.id,
    name: a.label || a.institution || "Account",
    accountNumber: a.accountNumber,
    accountType: a.accountType,
  }));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Accounts"
        description="Every account and asset in one ledger. Cash, retirement, assets and debts share the same balance history."
        actions={
          <>
            {canSync && <SyncNowButton />}
            <MoveBalances
              accounts={choices}
              balances={balances.map((b) => ({
                id: b.id,
                accountId: b.accountId,
                asOf: b.asOf,
                balance: b.balance,
                creditLimit: b.creditLimit,
                apr: b.apr,
                minPayment: b.minPayment,
                note: b.note,
                source: b.source,
              }))}
            />
            <MergeAccounts accounts={choices} />
            <AddAsset />
            <AddAccount />
          </>
        }
      />

      <div className="mp-grid mp-grid--keep2" style={{ "--cols": 3 } as React.CSSProperties}>
        <Card>
          <StatTile label="Cash on hand" value={cashOnHand} />
        </Card>
        <Card>
          <StatTile label="Owed" value={owed} kind="owed" />
        </Card>
        {/* Two KPIs per row on phones (kit) — net worth is the third, so it's desktop-only. */}
        <Card className="max-md:hidden">
          <StatTile
            label="Net worth"
            value={<Money value={netWorth} kind="neutral" />}
            sub={
              retirementTotal || assetsTotal ? (
                <>
                  incl. {[retirementTotal ? `${wholeUsd.format(retirementTotal)} retirement` : null, assetsTotal ? `${wholeUsd.format(assetsTotal)} assets` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </>
              ) : undefined
            }
            delta={
              netDelta != null && Math.round(netDelta) !== 0
                ? {
                    dir: netDelta > 0 ? "up" : "down",
                    label: `${netDelta > 0 ? "+" : "−"}${wholeUsd.format(Math.abs(netDelta))} in 30 days`,
                  }
                : undefined
            }
          />
        </Card>
      </div>

      <Card title="Cash" meta={count(listed(cashAccounts).length)}>
        {listed(cashAccounts).map(card)}
        {listed(cashAccounts).length === 0 && (
          <EmptyState
            compact
            icon="landmark"
            title="No cash accounts yet"
            body="Add your checking, savings or wallet to track cash on hand over time."
          />
        )}
      </Card>

      {listed(retirementAccounts).length > 0 && (
        <Card title="Investments" meta={`${count(listed(retirementAccounts).length)} · ${wholeUsd.format(retirementTotal)}`}>
          {listed(retirementAccounts).map(card)}
        </Card>
      )}

      <Card title="Assets" meta={activeAssets.length ? `${activeAssets.length} · ${wholeUsd.format(activeAssetsTotal)}` : undefined}>
        {activeAssets.map(assetRow)}
        {activeAssets.length === 0 && (
          <EmptyState
            compact
            icon="car"
            title="No assets yet"
            body={
              archivedAssets.length
                ? "Every asset is archived — they're in the Archived card below."
                : "Add a car, a house or anything else worth money. Its value counts toward net worth, not cash on hand."
            }
          />
        )}
      </Card>

      {listed(otherAccounts).length > 0 && (
        <Card title="Other accounts" meta={count(listed(otherAccounts).length)}>
          {listed(otherAccounts).map(card)}
        </Card>
      )}

      {listed(creditAccounts).length > 0 && (
        <Card title="Credit cards" meta={count(listed(creditAccounts).length)} action={onDebts}>
          {listed(creditAccounts).map(liabilityRow)}
        </Card>
      )}

      {listed(loanAccounts).length > 0 && (
        <Card title="Loans" meta={count(listed(loanAccounts).length)} action={onDebts}>
          {listed(loanAccounts).map(liabilityRow)}
        </Card>
      )}

      {/* Cards and loans archive from Debts (their edit home); here they're read-only rows. */}
      <ArchivedSection
        count={archived.length + archivedAssets.length}
        noun={!archivedAssets.length ? "account" : !archived.length ? "asset" : "item"}
        blurb={archivedAssets.length ? "Paid off, closed or sold — kept for history." : undefined}
      >
        <div>{archived.map((a) => (isLiability(a.accountType) ? liabilityRow(a) : card(a)))}</div>
        {archivedAssets.length > 0 && <div>{archivedAssets.map((a) => assetRow(a))}</div>}
      </ArchivedSection>
    </div>
  );
}
