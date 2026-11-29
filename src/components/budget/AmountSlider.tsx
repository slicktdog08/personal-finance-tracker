"use client";

import { useState } from "react";
import { Input, Slider } from "@/components/ds";

/**
 * Desktop money control: the design system's slider in the envelope's color and a typed field
 * to its right. `onChange` fires while dragging; `onCommit` once on release / blur / Enter /
 * arrow keys — so a drag is one server write, not fifty.
 */
export function AmountSlider({
  value,
  max,
  min = 0,
  step = 5,
  color,
  disabled,
  ariaLabel,
  onChange,
  onCommit,
  onBelowMin,
}: {
  value: number;
  max: number;
  min?: number;
  step?: number;
  color?: string | null;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (v: number) => void;
  onCommit?: (v: number) => void;
  /** A typed amount under `min` was committed (and floored to `min`): say why it didn't stick. */
  onBelowMin?: (attempted: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const hi = Math.max(max, value, min + step);
  const raw = (s: string) => {
    const n = Number(s.replace(/[$,\s]/g, ""));
    return s.trim() === "" || Number.isNaN(n) ? null : Math.round(n);
  };
  const parse = (s: string) => {
    const n = raw(s);
    return n == null ? null : Math.max(min, n);
  };
  const commit = (v: number) => onCommit?.(v);
  return (
    <div className="flex items-center gap-3 min-w-0 flex-1">
      <Slider
        min={min}
        max={hi}
        step={step}
        value={Math.min(Math.max(value, min), hi)}
        color={color ?? undefined}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={onChange}
        onPointerUp={(e) => commit(Number((e.target as HTMLInputElement).value))}
        // Touch browsers can end a drag without a pointerup (the gesture turns into a scroll and is
        // cancelled) — commit on touchend too, or the drag only ever previews.
        onTouchEnd={(e) => commit(Number((e.target as HTMLInputElement).value))}
        onKeyUp={(e) => {
          if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key))
            commit(Number((e.target as HTMLInputElement).value));
        }}
        className="flex-1 min-w-16 cursor-pointer disabled:cursor-default disabled:opacity-40"
      />
      <div className="w-28 shrink-0">
        <Input
          money
          icon="dollar-sign"
          aria-label={`${ariaLabel} (typed)`}
          value={text ?? String(value)}
          disabled={disabled}
          onFocus={() => setText(String(value))}
          onChange={(e) => {
            setText(e.target.value);
            const n = parse(e.target.value);
            if (n != null) onChange(n);
          }}
          onBlur={() => {
            const typed = text != null ? raw(text) : null;
            setText(null);
            if (typed == null) return;
            if (typed < min) onBelowMin?.(typed);
            commit(Math.max(min, typed));
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="h-9 font-semibold"
        />
      </div>
    </div>
  );
}
