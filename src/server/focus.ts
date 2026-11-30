import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { appSettings } from "@/server/db/schema";
import { FINANCIAL_FOCUSES, type FinancialFocus } from "@/constants/enums";

// The app-wide focus (debt payoff vs. net-worth growth). One app_settings row; a missing or
// unreadable value means the app's original framing, debt payoff. See net-worth-focus.md.
export const FOCUS_KEY = "financial_focus";

export function normalizeFocus(v: unknown): FinancialFocus {
  const raw = v && typeof v === "object" && "focus" in v ? (v as { focus: unknown }).focus : v;
  return FINANCIAL_FOCUSES.includes(raw as FinancialFocus) ? (raw as FinancialFocus) : "debt_payoff";
}

export async function getFinancialFocus(): Promise<FinancialFocus> {
  const [row] = await db
    .select({ value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.settingKey, FOCUS_KEY))
    .limit(1);
  return normalizeFocus(row?.value);
}

export async function writeFinancialFocus(focus: FinancialFocus): Promise<void> {
  const value = { focus };
  await db.insert(appSettings).values({ settingKey: FOCUS_KEY, value }).onDuplicateKeyUpdate({ set: { value } });
}
