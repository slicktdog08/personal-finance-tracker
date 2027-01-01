// Liquid total: cash on hand plus the investments that could be sold for cash — taxable brokerage
// and crypto accounts. Retirement accounts stay out (penalties, not just a sale, stand in the way).
// It is "liquid-ish": a market value before taxes, fees and settlement time, so it never feeds cash
// on hand, Safe to spend or the budget. Pure, so the dashboard, the MCP tools and tests agree.
import { LIQUID_INVESTMENT_ACCOUNT_TYPES } from "@/constants/enums";

export interface LiquidAccountInput {
  id: number;
  name: string;
  accountType: string | null;
  /** Latest recorded balance; null when none has been recorded. */
  balance: number | null;
  asOf: string | null;
}

export interface LiquidTotal {
  cash: number;
  /** Market value of the brokerage and crypto accounts. */
  investments: number;
  total: number;
  /** The accounts behind `investments`, largest first. Empty ones are left out. */
  accounts: { id: number; name: string; balance: number; asOf: string | null }[];
}

const cents = (n: number) => Math.round(n * 100) / 100;

/** `accounts` may hold any account type; only the sellable investment ones are counted. */
export function liquidTotal(cash: number, accounts: LiquidAccountInput[]): LiquidTotal {
  const counted: LiquidTotal["accounts"] = [];
  for (const a of accounts) {
    if (!LIQUID_INVESTMENT_ACCOUNT_TYPES.includes(a.accountType ?? "") || !a.balance) continue;
    counted.push({ id: a.id, name: a.name, balance: a.balance, asOf: a.asOf });
  }
  counted.sort((a, b) => b.balance - a.balance);
  const investments = cents(counted.reduce((s, a) => s + a.balance, 0));
  return { cash: cents(cash), investments, total: cents(cash + investments), accounts: counted };
}
