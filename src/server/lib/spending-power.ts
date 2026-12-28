// Spending power: everything that could be spent right now — the cash in every cash account plus
// the unused credit on every open card. Pure, so the dashboard and tests share one definition.

export interface SpendingPowerCard {
  id: number;
  name: string;
  active: boolean;
  /** Owed on the card (a liability balance); null when no balance has been recorded. */
  balance: number | null;
  creditLimit: number | null;
}

export interface SpendingPower {
  cash: number;
  creditAvailable: number;
  total: number;
  /** Cards that contribute available credit, most room first. */
  cards: { id: number; name: string; available: number; limit: number }[];
  /** Open cards with no limit on record — they can't be counted, so the widget says so. */
  missingLimit: number;
}

export interface CreditStanding {
  /** Owed on the open cards that have a limit — the numerator of utilization. */
  owed: number;
  /** Those cards' limits added up. */
  limit: number;
  /** Unused credit on them; the same figure as SpendingPower.creditAvailable. */
  available: number;
  /** owed ÷ limit as a percentage; null when no open card has a limit. */
  utilization: number | null;
}

/**
 * How much of the available credit is in use, over the same cards spending power counts: open,
 * with a limit on record. A closed card's limit is not credit you can use, so it neither pads
 * "available" nor dilutes utilization (it used to do both, while spending power left it out —
 * two tiles on one screen disagreeing about the same cards). A card in credit owes nothing.
 * What a closed card still owes is debt and stays in the owed total the caller shows; it just
 * isn't measured against limits that no longer exist.
 */
export function creditStanding(cards: SpendingPowerCard[]): CreditStanding {
  let owed = 0;
  let limit = 0;
  let available = 0;
  for (const c of cards) {
    if (!c.active || c.creditLimit == null || c.creditLimit <= 0) continue;
    const bal = Math.max(0, c.balance ?? 0);
    owed += bal;
    limit += c.creditLimit;
    available += Math.max(0, c.creditLimit - bal);
  }
  return { owed, limit, available, utilization: limit > 0 ? (owed / limit) * 100 : null };
}

/**
 * Each card counts as limit − balance, floored at zero: a card over its limit has no room left,
 * and must not eat into the cash or the other cards' room. Closed cards and cards without a
 * recorded limit contribute nothing. A card with a limit but no recorded balance counts as unused.
 */
export function spendingPower(cash: number, cards: SpendingPowerCard[]): SpendingPower {
  let missingLimit = 0;
  const counted: SpendingPower["cards"] = [];
  for (const c of cards) {
    if (!c.active) continue;
    if (c.creditLimit == null || c.creditLimit <= 0) {
      missingLimit++;
      continue;
    }
    const available = Math.max(0, c.creditLimit - Math.max(0, c.balance ?? 0));
    counted.push({ id: c.id, name: c.name, available, limit: c.creditLimit });
  }
  counted.sort((a, b) => b.available - a.available);
  const creditAvailable = counted.reduce((s, c) => s + c.available, 0);
  return { cash, creditAvailable, total: cash + creditAvailable, cards: counted, missingLimit };
}
