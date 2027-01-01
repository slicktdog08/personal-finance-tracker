import Link from "next/link";
import { Money, ProgressBar, StatTile } from "@/components/ds";
import type { LiquidTotal } from "@/server/lib/liquid";
import { dayLabel } from "./kit";

const CASH_COLOR = "var(--mp-accent)";
const INVESTED_COLOR = "#8b5cf6";

/**
 * Cash on hand plus what could be sold for cash (brokerage, crypto). Kept apart from the Cash on
 * hand tile on purpose: this figure moves with the market, and selling can cost taxes and days.
 */
export function LiquidFunds({ data, cashAsOf }: { data: LiquidTotal; cashAsOf: string | null }) {
  const { cash, investments, total, accounts } = data;
  const barMax = Math.max(0, cash) + Math.max(0, investments);
  return (
    <div>
      <StatTile
        label="Liquid total"
        icon="landmark"
        value={<Money value={total} kind="neutral" />}
        sub="Cash on hand + investments you could sell. Before taxes, fees and market moves."
      />
      {barMax > 0 && (
        <ProgressBar
          size="sm"
          className="mt-3"
          max={barMax}
          label="Cash vs sellable investments"
          segments={[
            { value: Math.max(0, cash), color: CASH_COLOR },
            { value: Math.max(0, investments), color: INVESTED_COLOR },
          ]}
        />
      )}
      <ul className="mt-3 space-y-1.5 text-sm">
        <Row color={CASH_COLOR} name="Cash on hand" value={cash} asOf={cashAsOf} />
        {accounts.map((a) => (
          <Row key={a.id} color={INVESTED_COLOR} name={a.name} value={a.balance} asOf={a.asOf} />
        ))}
      </ul>
    </div>
  );
}

function Row({ color, name, value, asOf }: { color: string; name: string; value: number; asOf: string | null }) {
  return (
    <li className="flex items-baseline justify-between gap-3">
      <span className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className="inline-block size-2 shrink-0 rounded-full" style={{ background: color }} />
        <Link href="/accounts" className="truncate hover:underline">
          {name}
        </Link>
      </span>
      <span className="shrink-0 text-right">
        <Money value={value} kind="neutral" />
        {asOf && <span className="ml-2 text-xs text-fg-3">{dayLabel(asOf)}</span>}
      </span>
    </li>
  );
}
