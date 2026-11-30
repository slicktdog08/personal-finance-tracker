"use server";

import { revalidatePath } from "next/cache";
import { FINANCIAL_FOCUSES, type FinancialFocus } from "@/constants/enums";
import { requireSession } from "@/server/auth/session";
import { writeFinancialFocus } from "@/server/focus";

/** Switch the app-wide focus. Every surface that frames the month by it re-renders. */
export async function setFinancialFocus(focus: string): Promise<{ ok: boolean; error?: string }> {
  await requireSession();
  if (!FINANCIAL_FOCUSES.includes(focus as FinancialFocus)) return { ok: false, error: "Unknown focus." };
  await writeFinancialFocus(focus as FinancialFocus);
  revalidatePath("/budget");
  revalidatePath("/dashboard");
  revalidatePath("/debts");
  return { ok: true };
}
