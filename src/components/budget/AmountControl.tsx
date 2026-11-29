"use client";

import { useState, type ReactNode } from "react";
import { Notice } from "@/components/ds";
import { useIsDesktop } from "@/components/ui/useMediaQuery";
import { AmountSlider } from "@/components/budget/AmountSlider";
import { AmountStepper } from "@/components/budget/AmountStepper";

/**
 * The one amount control: slider + typed field at md and up, − / number / + below. Both call
 * `onCommit` once per settled change; a slider drag previews locally (draft dropped when the
 * committed prop arrives) and optionally via `onPreview`.
 */
export function AmountControl({
  value,
  max,
  min = 0,
  step = 25,
  sliderStep,
  color,
  disabled = false,
  ariaLabel,
  onCommit,
  onPreview,
  belowMin,
}: {
  value: number;
  max: number;
  min?: number;
  step?: number;
  sliderStep?: number;
  color?: string | null;
  disabled?: boolean;
  ariaLabel: string;
  onCommit: (v: number) => void;
  onPreview?: (v: number) => void;
  /**
   * What to say when someone types an amount under `min`. Without it the amount is floored to
   * `min` silently — which reads as "it won't save" when `min` is a floor the user didn't set.
   */
  belowMin?: (attempted: number) => ReactNode;
}) {
  const desktop = useIsDesktop();
  const [draft, setDraft] = useState<number | null>(null);
  const [last, setLast] = useState(value);
  const [rejected, setRejected] = useState<number | null>(null);
  if (last !== value) {
    setLast(value);
    setDraft(null);
    // The amount moved for any reason other than the floor — the warning is about a past attempt.
    if (value !== min) setRejected(null);
  }
  const onBelowMin = belowMin ? setRejected : undefined;
  const commitAbove = (v: number) => {
    if (v > min) setRejected(null);
    onCommit(v);
  };
  const notice =
    belowMin && rejected != null ? (
      <Notice tone="warn" className="mt-2">
        {belowMin(rejected)}
      </Notice>
    ) : null;
  if (!desktop)
    return (
      <div className="w-full">
        <AmountStepper value={value} step={step} min={min} max={max} disabled={disabled} ariaLabel={ariaLabel} onCommit={commitAbove} onBelowMin={onBelowMin} />
        {notice}
      </div>
    );
  return (
    <div className="w-full">
      <AmountSlider
        value={draft ?? value}
        max={max}
        min={min}
        step={sliderStep ?? Math.max(1, Math.round(step / 5))}
        color={color}
        disabled={disabled}
        ariaLabel={ariaLabel}
        onChange={(v) => {
          setDraft(v);
          onPreview?.(v);
        }}
        onCommit={(v) => {
          if (v > min) setRejected(null);
          if (v !== value) onCommit(v);
          else setDraft(null);
        }}
        onBelowMin={onBelowMin}
      />
      {notice}
    </div>
  );
}
