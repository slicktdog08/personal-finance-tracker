import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { creditStanding, spendingPower, type SpendingPowerCard } from "@/server/lib/spending-power";

const card = (id: number, balance: number | null, creditLimit: number | null, active = true): SpendingPowerCard => ({
  id,
  name: `Card ${String.fromCharCode(64 + id)}`,
  active,
  balance,
  creditLimit,
});

describe("spendingPower", () => {
  test("adds cash to the unused credit on each card", () => {
    const p = spendingPower(2000, [card(1, 400, 1000), card(2, 1500, 5000)]);
    assert.equal(p.creditAvailable, 4100);
    assert.equal(p.total, 6100);
    assert.deepEqual(p.cards.map((c) => c.available), [3500, 600]);
  });

  test("a card over its limit adds nothing rather than subtracting", () => {
    const p = spendingPower(500, [card(1, 1200, 1000), card(2, 0, 300)]);
    assert.equal(p.creditAvailable, 300);
    assert.equal(p.total, 800);
  });

  test("skips closed cards and counts open cards without a limit as missing", () => {
    const p = spendingPower(100, [card(1, 0, 2000, false), card(2, 50, null), card(3, null, 700)]);
    assert.equal(p.creditAvailable, 700);
    assert.equal(p.missingLimit, 1);
    assert.equal(p.cards.length, 1);
  });

  test("a credit balance (overpaid card) doesn't raise the room above the limit", () => {
    const p = spendingPower(0, [card(1, -50, 1000)]);
    assert.equal(p.creditAvailable, 1000);
  });
});

describe("creditStanding", () => {
  test("utilization and available credit are measured over open cards with a limit", () => {
    const s = creditStanding([card(1, 400, 1000), card(2, 1500, 5000)]);
    assert.equal(s.owed, 1900);
    assert.equal(s.limit, 6000);
    assert.equal(s.available, 4100);
    assert.equal(Math.round(s.utilization! * 10) / 10, 31.7);
  });

  test("a closed card's limit neither pads available credit nor dilutes utilization", () => {
    // Card B is closed with a $5,000 limit still on record. Counting it read 6.7% used and
    // $5,600 available; the open card alone is 40% used with $600 left.
    const s = creditStanding([card(1, 400, 1000), card(2, 0, 5000, false)]);
    assert.equal(s.limit, 1000);
    assert.equal(s.available, 600);
    assert.equal(s.utilization, 40);
  });

  test("what a closed card still owes is not measured against limits that no longer exist", () => {
    const s = creditStanding([card(1, 400, 1000), card(2, 700, 5000, false)]);
    assert.equal(s.owed, 400);
    assert.equal(s.utilization, 40);
  });

  test("a card in credit owes nothing, and a card over its limit has no room", () => {
    const s = creditStanding([card(1, -25, 1000), card(2, 1200, 1000)]);
    assert.equal(s.owed, 1200);
    assert.equal(s.available, 1000);
    assert.equal(s.utilization, 60);
  });

  test("agrees with spending power's available credit on the same cards", () => {
    const cards = [card(1, 400, 1000), card(2, 1200, 1000), card(3, 0, 5000, false), card(4, 50, null), card(5, null, 800)];
    assert.equal(creditStanding(cards).available, spendingPower(0, cards).creditAvailable);
  });

  test("no open card with a limit: nothing to measure", () => {
    assert.deepEqual(creditStanding([card(1, 50, null), card(2, 0, 5000, false)]), { owed: 0, limit: 0, available: 0, utilization: null });
  });
});
