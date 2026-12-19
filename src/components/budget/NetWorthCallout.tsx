import { Badge, Card, Glyph, Money, StatTile } from "@/components/ds";
import { Sparkline } from "@/components/charts/Sparkline";
import { prettyPeriod, shortMonthLabel } from "@/server/lib/period";
import type { NetWorthStats } from "@/server/lib/net-worth-stats";

export type NetWorthSummary = NetWorthStats & { trend: { label: string; value: number }[] };

const longMonth = (label: string) => {
  const [y, m] = label.split("-").map(Number);
  return y && m ? prettyPeriod(y, m) : label;
};
const pct = (r: number | null) => (r == null ? "—" : `${Math.round(r * 100)}%`);

/**
 * The net-worth focus's KPI row, in place of the payoff-era tiles: how much of the month you
 * kept, what net worth did, how many months your cash covers, and cash at month end.
 */
export function NetWorthTiles({
  stats,
  projectedEndCash,
  cashProjected,
}: {
  stats: NetWorthSummary;
  projectedEndCash: number | null;
  cashProjected: number | null;
}) {
  const { saved, netWorth, runway } = stats;
  const short = runway.months != null && runway.months < runway.targetMonths;
  return (
    <div className="mp-grid mp-grid--keep2" style={{ "--cols": 4 } as React.CSSProperties}>
      <Card>
        <StatTile
          size="sm"
          label="Savings rate"
          value={pct(saved.rate.actual)}
          sub={
            <>
              <Money value={saved.actual} kind={saved.actual >= 0 ? "income" : "over"} whole /> kept · plan {pct(saved.rate.planned)}
            </>
          }
        />
      </Card>
      <Card>
        <StatTile
          size="sm"
          label="Net worth this month"
          value={
            netWorth.change == null ? (
              "—"
            ) : (
              <Money value={netWorth.change} kind={netWorth.change >= 0 ? "income" : "over"} sign="always" cents="inline" />
            )
          }
          sub={
            netWorth.plannedChange != null ? (
              <>
                plan <Money value={netWorth.plannedChange} kind="neutral" sign="always" whole /> · markets included
              </>
            ) : (
              "set the month's income to plan it"
            )
          }
        />
      </Card>
      <Card>
        <StatTile
          size="sm"
          label="Emergency runway"
          value={runway.months != null ? `${runway.months.toFixed(1)} mo` : "—"}
          kind={short ? "over" : "neutral"}
          sub={
            runway.monthlySpend > 0 ? (
              <>
                target {runway.targetMonths} mo of <Money value={runway.monthlySpend} kind="neutral" whole />
              </>
            ) : (
              "no spending history yet"
            )
          }
        />
      </Card>
      <Card>
        <StatTile
          size="sm"
          label="Cash by month end"
          value={projectedEndCash != null ? projectedEndCash : "—"}
          kind="plan"
          sub={
            cashProjected != null ? (
              <>
                <Money value={cashProjected} kind={cashProjected >= 0 ? "income" : "over"} sign="always" /> vs month start
              </>
            ) : (
              "record a balance to project"
            )
          }
        />
      </Card>
    </div>
  );
}

/**
 * "If this plan holds…" for the net-worth focus: the trend line, where net worth stands, and when
 * each goal lands at this month's pace. Replaces the payoff callout.
 */
export function NetWorthCallout({
  stats,
  sink,
}: {
  stats: NetWorthSummary;
  /** The month's leftover target, if any. A month built under the payoff focus still sweeps to a card. */
  sink: { label: string; kind: string } | null;
}) {
  const leftoverTo = !sink ? null : sink.kind === "savings" ? sink.label : `${sink.label} (this month was built for paying off debt)`;
  const { netWorth, goals } = stats;
  const open = goals.filter((g) => !g.done);
  const next = open.filter((g) => g.eta).sort((a, b) => (a.eta! < b.eta! ? -1 : 1))[0] ?? null;
  return (
    <section className="rounded-card bg-accent-soft p-5 md:p-6">
      <div className="flex items-start gap-3.5">
        <Glyph icon="trending-up" color="var(--mp-accent)" size="lg" className="max-sm:hidden" />
        <div className="grid min-w-0 flex-1 gap-1.5">
          <p className="font-display text-[17px] font-semibold leading-snug text-fg">
            {netWorth.now != null ? (
              <>
                Net worth is <Money value={netWorth.now} kind="neutral" whole />
                {netWorth.change != null && (
                  <>
                    , <Money value={netWorth.change} kind={netWorth.change >= 0 ? "income" : "over"} sign="always" whole /> this month
                  </>
                )}
                .
              </>
            ) : (
              "Record balances to track net worth."
            )}
          </p>
          <p className="text-sm text-fg-2">
            {next ? (
              <>
                At this month&apos;s pace, {next.name} reaches <Money value={next.target} kind="neutral" whole /> by{" "}
                <span className="text-accent-text">{longMonth(next.eta!)}</span>.
              </>
            ) : goals.length === 0 ? (
              <>Add an emergency fund or another goal on Goals and the plan fills it before Invest.</>
            ) : open.length === 0 ? (
              <>Every goal is fully funded.{leftoverTo ? <> The leftover goes to {leftoverTo}.</> : null}</>
            ) : (
              <>No goal gets money this month.{leftoverTo ? <> The leftover goes to {leftoverTo}.</> : null}</>
            )}
          </p>
          {open.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-2">
              {open.map((g) => (
                <Badge
                  key={g.goalId}
                  variant="outline"
                  dot={false}
                  label={`${g.name} · ${g.eta ? shortMonthLabel(g.eta) : "not funded this month"}`}
                />
              ))}
            </div>
          )}
          {stats.trend.length > 1 && (
            <div className="mt-2 max-w-md">
              <Sparkline
                color="var(--mp-accent)"
                points={stats.trend.map((t) => ({ label: shortMonthLabel(t.label), value: t.value }))}
              />
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
