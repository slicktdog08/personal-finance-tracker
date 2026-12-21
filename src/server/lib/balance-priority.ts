// Which balance snapshot counts when an account has several on one date. This is the only place
// the rule lives; every reader of account_balances gets its rows through orderSnapshots or
// effectiveSnapshots. Pure (no DB), so it's unit-testable and scripts can use it.
//
// Voided rows never count. Among the rest, taken in the order they were recorded, the latest wins,
// except that a bank or statement figure never displaces one a person stood behind ("held"):
//   - manual, advisor and unknown rows hold the date. Unknown (no source: rows from before sources
//     were recorded) is treated as hand-entered so sync can't outrank a balance someone typed.
//   - a `transaction` row (adjustBalance) is arithmetic on the balance before it, so it replaces
//     whatever it was computed from but only holds the date if that did. A later sync therefore
//     replaces an adjustment made on top of a synced balance, but not one made on a manual count.
import { BALANCE_SOURCES } from "@/constants/enums";

export interface RankedSnapshot {
  id: number;
  accountId: number;
  asOf: string; // "2026-03-14"
  source: string | null;
  createdAt: Date | null;
  voidedAt?: Date | null;
}

const HOLDS: readonly string[] = [BALANCE_SOURCES.manual, BALANCE_SOURCES.advisor];

const byRecorded = (a: RankedSnapshot, b: RankedSnapshot) =>
  (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0) || a.id - b.id;

/** The snapshot that counts among one account's rows for one date; null when all are voided. */
export function effectiveSnapshot<T extends RankedSnapshot>(rows: T[]): T | null {
  let winner: T | null = null;
  let held = false;
  for (const r of rows.filter((x) => !x.voidedAt).sort(byRecorded)) {
    if (r.source == null || HOLDS.includes(r.source)) {
      winner = r;
      held = true;
    } else if (r.source === BALANCE_SOURCES.transaction || !held) {
      winner = r;
    }
  }
  return winner;
}

/**
 * Live snapshots ascending by date; within one account's date the one that counts comes last. So
 * "the last row on or before a day" is always the right balance, and scanning backwards meets it
 * first.
 */
export function orderSnapshots<T extends RankedSnapshot>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    if (r.voidedAt) continue;
    const key = `${r.asOf}|${r.accountId}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  const out: T[] = [];
  for (const g of groups.values()) {
    if (g.length > 1) {
      const top = effectiveSnapshot(g);
      g.sort((a, b) => (a === top ? 1 : b === top ? -1 : byRecorded(a, b)));
    }
    out.push(...g);
  }
  return out.sort((a, b) => (a.asOf < b.asOf ? -1 : a.asOf > b.asOf ? 1 : 0)); // stable: groups stay together
}

/** One row per account and date, the one that counts, ascending by date. */
export function effectiveSnapshots<T extends RankedSnapshot>(rows: T[]): T[] {
  const ordered = orderSnapshots(rows);
  const last = new Map<string, T>();
  for (const r of ordered) last.set(`${r.asOf}|${r.accountId}`, r);
  return ordered.filter((r) => last.get(`${r.asOf}|${r.accountId}`) === r);
}
