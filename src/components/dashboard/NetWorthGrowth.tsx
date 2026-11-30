import Link from "next/link";
import { Money, ProgressBar, StatTile } from "@/components/ds";
import { shortMonthLabel } from "@/server/lib/period";
import type { NetWorthSummary } from "@/components/budget/NetWorthCallout";

/**
 * The net-worth focus's widget, in the slot the debt-payoff widget uses: what net worth did this
 * month, the savings rate, how close cash is to the emergency target, and the next goal to land.
 */
export function NetWorthGrowth({ stats, periodLabel }: { stats: NetWorthSummary | null; periodLabel: string }) {
  if (!stats)
    return (
      <p className="text-sm text-fg-3">
        No budget for this month yet.{" "}
        <Link href={`/budget?period=${periodLabel}`} className="underline underline-offset-2">
          Plan it
        </Link>{" "}
        to see your savings rate and where the leftover goes.
      </p>
    );
  const { netWorth, saved, runway, goals } = stats;
  const next = goals.filter((g) => !g.done && g.eta).sort((a, b) => (a.eta! < b.eta! ? -1 : 1))[0] ?? null;
  const pct = (r: number | null) => (r == null ? "—" : `${Math.round(r * 100)}%`);
  return (
    <div>
      <StatTile
        label="Net worth this month"
        value={
          netWorth.change == null ? (
            "—"
          ) : (
            <Money value={netWorth.change} kind={netWorth.change >= 0 ? "income" : "over"} sign="always" cents="inline" />
          )
        }
        sub={
          netWorth.now != null ? (
            <>
              now <Money value={netWorth.now} kind="neutral" whole />
            </>
          ) : undefined
        }
      />
      <ProgressBar
        value={Math.min(runway.months ?? 0, runway.targetMonths)}
        max={runway.targetMonths || 1}
        color="var(--mp-money-plan)"
        className="mt-3.5"
        label="Emergency runway against its target"
        legendLeft={runway.months != null ? `${runway.months.toFixed(1)} months of spending in cash` : "No runway yet"}
        legendRight={`target ${runway.targetMonths} mo`}
      />
      <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-3">
        <span>
          Savings rate {pct(saved.rate.actual)} · plan {pct(saved.rate.planned)}
        </span>
        {next && (
          <span>
            {next.name} by {shortMonthLabel(next.eta!)}
          </span>
        )}
      </div>
    </div>
  );
}
