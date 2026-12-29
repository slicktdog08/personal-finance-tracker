/**
 * Read-only report on balance snapshots. Works before and after migration 0038.
 *
 * Usage:
 *   npx tsx scripts/balance-report.ts --from 2026-01-01 --to 2026-01-31
 *
 * Prints:
 *   1. Every date, in all history, where the same-day priority rule (lib/balance-priority.ts)
 *      picks a different snapshot than the old "highest id wins", and every day whose chart total
 *      that changes.
 *   2. For the range: daily totals, and every snapshot with the one that counts marked.
 *
 * The session is opened READ ONLY, so MySQL itself refuses any write. The output is real
 * financial data: keep it out of tracked files.
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });

import mysql from "mysql2/promise";
import { parseDbUrl } from "../src/server/lib/db-url";
import { effectiveSnapshots, type RankedSnapshot } from "../src/server/lib/balance-priority";
import { comparableNetWorth, dailyBalances, daysBetween } from "../src/server/lib/trends";
import { CASH_ACCOUNT_TYPES, RETIREMENT_ACCOUNT_TYPES } from "../src/constants/enums";

type Snap = RankedSnapshot & { balance: number; note: string | null; recorded: string | null };

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};

async function main() {
  const [from, to] = [arg("from"), arg("to")];
  const isDate = (s?: string): s is string => /^\d{4}-\d{2}-\d{2}$/.test(s ?? "");
  if (!isDate(from) || !isDate(to) || from > to) {
    console.error("Usage: npx tsx scripts/balance-report.ts --from YYYY-MM-DD --to YYYY-MM-DD");
    process.exit(1);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("✗ DATABASE_URL is not set (.env.local).");
    process.exit(1);
  }
  const conn = await mysql.createConnection({ ...parseDbUrl(url), dateStrings: true });
  try {
    await conn.query("SET SESSION TRANSACTION READ ONLY");
    await conn.query("START TRANSACTION");
    const rowsOf = async (sql: string) => (await conn.query(sql))[0] as Record<string, string | number | null>[];
    const migrated = (await rowsOf("SHOW COLUMNS FROM account_balances LIKE 'voided_at'")).length > 0;
    const accounts = new Map(
      (await rowsOf("SELECT id, label, account_number, account_type FROM accounts")).map((a) => [
        Number(a.id),
        { label: String(a.label ?? `…${a.account_number}`), type: String(a.account_type ?? "") },
      ]),
    );
    const snaps: Snap[] = (
      await rowsOf(
        `SELECT id, account_id, balance, as_of, source, note, created_at, UNIX_TIMESTAMP(created_at) AS epoch
           FROM account_balances ${migrated ? "WHERE voided_at IS NULL" : ""} ORDER BY as_of, id`,
      )
    ).map((r) => ({
      id: Number(r.id),
      accountId: Number(r.account_id),
      asOf: String(r.as_of),
      balance: Number(r.balance),
      note: r.note as string | null,
      // The migration labels these; before it, sync's note is the only marker.
      source: (r.source as string | null) ?? (String(r.note ?? "").startsWith("Synced from ") ? "sync" : null),
      recorded: r.created_at as string | null,
      createdAt: r.epoch == null ? null : new Date(Number(r.epoch) * 1000),
    }));
    const assets = new Map<number, { asOf: string; balance: number }[]>();
    for (const v of await rowsOf("SELECT asset_id, value, as_of FROM asset_values ORDER BY as_of, id")) {
      const id = Number(v.asset_id);
      assets.set(id, [...(assets.get(id) ?? []), { asOf: String(v.as_of), balance: Number(v.value) }]);
    }

    const totals = (rows: Snap[], start: string, end: string) => {
      const by = new Map<number, Snap[]>();
      for (const r of rows) {
        const list = by.get(r.accountId);
        if (list) list.push(r);
        else by.set(r.accountId, [r]);
      }
      const daily = dailyBalances(
        daysBetween(start, end),
        [...by].map(([id, s]) => ({ type: accounts.get(id)?.type ?? "", snaps: s })),
        [...assets.values()],
        { cash: CASH_ACCOUNT_TYPES, retirement: RETIREMENT_ACCOUNT_TYPES },
      );
      const net = comparableNetWorth(daily);
      return daily.map((d) => ({ date: d.label, cash: d.cash, credit: d.credit, loans: d.loans, retirement: d.retirement, assets: d.assets, netWorth: net(d) }));
    };

    const effective = effectiveSnapshots(snaps);
    const winner = new Map(effective.map((s) => [`${s.accountId}|${s.asOf}`, s]));
    const old = new Map(snaps.map((s) => [`${s.accountId}|${s.asOf}`, s])); // ascending id: the last one stays
    const differs = [...old].filter(([k, o]) => winner.get(k)!.id !== o.id);

    console.log(`\n== Dates where the priority rule picks a different snapshot (${differs.length}) ==`);
    if (differs.length) {
      console.table(
        differs.map(([k, o]) => {
          const n = winner.get(k)!;
          return { date: o.asOf, account: accounts.get(o.accountId)?.label, oldId: o.id, old: o.balance, oldSource: o.source ?? "unknown", newId: n.id, new: n.balance, newSource: n.source ?? "unknown" };
        }),
      );
      const last = snaps[snaps.length - 1].asOf;
      const first = differs.reduce((m, [, o]) => (o.asOf < m ? o.asOf : m), last);
      const a = totals(snaps, first, last);
      const b = totals(effective, first, last);
      const changed = a.flatMap((d, i) =>
        (["cash", "credit", "loans", "retirement"] as const).flatMap((f) => (d[f] !== b[i][f] ? [{ date: d.date, figure: f, old: d[f], new: b[i][f] }] : [])),
      );
      console.log(`\nDaily chart totals that change (${changed.length}):`);
      if (changed.length) console.table(changed);
    } else console.log("None. No existing chart value changes.");

    console.log(`\n== Daily totals ${from} to ${to} ==`);
    console.table(totals(effective, from, to));

    console.log(`\n== Snapshots ${from} to ${to} (* = the one that counts) ==`);
    const winners = new Set(effective.map((s) => s.id));
    const inRange = snaps.filter((s) => s.asOf >= from && s.asOf <= to);
    // The balance each account carries into the range from before it.
    const carried = [...accounts.keys()].flatMap((id) => effective.findLast((s) => s.accountId === id && s.asOf < from) ?? []);
    const view = (s: Snap) => ({ date: s.asOf, account: accounts.get(s.accountId)?.label, "*": winners.has(s.id) ? "*" : "", id: s.id, balance: s.balance, source: s.source ?? "unknown", recorded: s.recorded, note: s.note });
    console.table(inRange.map(view));
    console.log("\nCarried in from before the range:");
    console.table(carried.map(view));
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error(`✗ ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
