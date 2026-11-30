"use client";

import { useOptimistic, useTransition } from "react";
import { Segmented } from "@/components/ds";
import { setFinancialFocus } from "@/server/actions/focus";
import type { FinancialFocus } from "@/constants/enums";

/**
 * The app-wide focus, where the plan is made. Debt payoff races high-interest debt; net worth
 * keeps debt at its minimum and saves the leftover. One write switches the budget headline, the
 * dashboard widget and the advisor's framing together. An existing month keeps its lines — the
 * switch changes how it's read, and the next month is drafted the new way.
 */
export function FocusSwitch({ value, disabled }: { value: FinancialFocus; disabled?: boolean }) {
  const [pending, start] = useTransition();
  const [shown, setShown] = useOptimistic(value);
  return (
    <div className={pending ? "opacity-70" : undefined}>
      <Segmented<FinancialFocus>
        label="Focus"
        value={shown}
        onChange={
          disabled
            ? undefined
            : (v) =>
                start(async () => {
                  setShown(v);
                  await setFinancialFocus(v);
                })
        }
        options={[
          { value: "net_worth", label: "Grow net worth" },
          { value: "debt_payoff", label: "Pay off debt" },
        ]}
      />
    </div>
  );
}
