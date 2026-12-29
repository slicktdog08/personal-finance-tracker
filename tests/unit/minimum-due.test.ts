import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { minimumDue } from "@/server/lib/debt";

describe("minimumDue", () => {
  test("a debt with a balance owes its recorded minimum", () => {
    assert.equal(minimumDue(2000, 50), 50);
  });

  test("a debt paid to $0 owes nothing, whatever its last statement asked for", () => {
    assert.equal(minimumDue(0, 35), 0);
  });

  test("a card in credit owes nothing", () => {
    assert.equal(minimumDue(-12.5, 35), 0);
  });

  test("a debt never needs more than it owes", () => {
    assert.equal(minimumDue(20, 35), 20);
  });

  test("an unknown balance keeps the recorded minimum", () => {
    assert.equal(minimumDue(null, 35), 35);
    assert.equal(minimumDue(undefined, 35), 35);
  });

  test("no recorded minimum is $0 due", () => {
    assert.equal(minimumDue(2000, null), 0);
    assert.equal(minimumDue(null, null), 0);
  });

  test("three cards, one with a balance: only that one's minimum is due", () => {
    const cards = [
      { balance: 300, min: 40 },
      { balance: 0, min: 35 },
      { balance: -5, min: 25 },
    ];
    assert.equal(cards.reduce((s, c) => s + minimumDue(c.balance, c.min), 0), 40);
  });
});
