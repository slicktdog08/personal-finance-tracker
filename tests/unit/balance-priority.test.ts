import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { effectiveSnapshot, effectiveSnapshots, orderSnapshots, type RankedSnapshot } from "@/server/lib/balance-priority";
import { comparableNetWorth, dailyBalances, daysBetween, snapshotPerDay } from "@/server/lib/trends";

const at = (n: number) => new Date(Date.UTC(2026, 2, 10, 0, n));
const row = (id: number, source: string | null, minute = id, extra: Partial<RankedSnapshot> = {}): RankedSnapshot => ({
  id, accountId: 1, asOf: "2026-03-10", source, createdAt: at(minute), ...extra,
});
const wins = (...rows: RankedSnapshot[]) => effectiveSnapshot(rows)?.id ?? null;

describe("same-day priority", () => {
  test("a manual or advisor figure beats sync whichever came first", () => {
    assert.equal(wins(row(1, "manual"), row(2, "sync")), 1);
    assert.equal(wins(row(1, "sync"), row(2, "manual")), 2);
    assert.equal(wins(row(1, "advisor"), row(2, "sync"), row(3, "statement"), row(4, "csv")), 1);
  });
  test("within a tier the latest recorded wins, not the highest id; ids break ties", () => {
    assert.equal(wins(row(1, "manual", 9), row(2, "advisor", 3)), 1);
    assert.equal(wins(row(1, "sync", 9), row(2, "sync", 3)), 1);
    assert.equal(wins(row(2, "sync", 5), row(1, "sync", 5)), 2);
  });
  test("unknown rows are treated as hand-entered", () => {
    assert.equal(wins(row(1, null), row(2, "sync")), 1);
  });
  test("an adjustment replaces what it was computed from, and yields to a later sync only on a synced base", () => {
    assert.equal(wins(row(1, "sync"), row(2, "transaction")), 2);
    assert.equal(wins(row(1, "sync"), row(2, "transaction"), row(3, "sync")), 3);
    assert.equal(wins(row(1, "manual"), row(2, "transaction")), 2);
    assert.equal(wins(row(1, "manual"), row(2, "transaction"), row(3, "sync")), 2);
  });
  test("voided rows never count", () => {
    assert.equal(wins(row(1, "sync"), row(2, "manual", 2, { voidedAt: at(5) })), 1);
    assert.equal(wins(row(1, "sync", 1, { voidedAt: at(5) })), null);
  });
  test("ordering puts the winner last on its date and keeps accounts apart", () => {
    const rows = [
      row(5, "sync", 5, { asOf: "2026-03-11" }), row(1, "manual"), row(2, "sync"),
      row(3, "sync", 3, { accountId: 2 }), row(4, "sync", 4, { voidedAt: at(9) }),
    ];
    assert.deepEqual(orderSnapshots(rows).filter((r) => r.accountId === 1).map((r) => r.id), [2, 1, 5]);
    assert.deepEqual(effectiveSnapshots(rows).map((r) => r.id).sort(), [1, 3, 5]);
  });
});

describe("daily totals", () => {
  const days = daysBetween("2026-03-01", "2026-03-04");
  test("days without a snapshot carry the last one forward; before the first there is none", () => {
    const snaps = [{ asOf: "2026-03-02", balance: 100 }, { asOf: "2026-03-04", balance: 80 }];
    assert.deepEqual(snapshotPerDay(days, snaps).map((s) => s?.balance ?? null), [null, 100, 100, 80]);
    const daily = dailyBalances(days, [{ type: "Checking", snaps }], [], { cash: ["Checking"], retirement: [] });
    assert.deepEqual(daily.map((d) => d.cash), [null, 100, 100, 80]);
  });
  test("net worth is held back until every kind of balance in the window is recorded", () => {
    const daily = dailyBalances(
      days,
      [{ type: "Checking", snaps: [{ asOf: "2026-02-01", balance: 500 }] }, { type: "Credit", snaps: [{ asOf: "2026-03-03", balance: 200 }] }],
      [[{ asOf: "2026-01-01", balance: 1000 }]],
      { cash: ["Checking"], retirement: [] },
    );
    assert.deepEqual(daily.map(comparableNetWorth(daily)), [null, null, 1300, 1300]);
  });
});
