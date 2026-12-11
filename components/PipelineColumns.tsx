"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { HIDE_COLUMNS_COOKIE } from "@/lib/pipelineView";

/**
 * Show/hide switches for the pipeline board's hideable columns (built-in: Engaged — active and
 * Lost / passed), one per column. Which ones are hidden is kept in a cookie, so the page renders
 * the same way on the next visit; the switches answer at once, without a round trip.
 */
const HiddenColumns = createContext<{ hidden: string[]; toggle: (stage: string) => void; show: (stage: string) => void } | null>(null);

/** The board's hidden columns and their switches; null off the Pipeline board. */
export function useHiddenColumns() {
  return useContext(HiddenColumns);
}

export function PipelineColumns({ initialHidden, children }: { initialHidden: string[]; children: ReactNode }) {
  const [hidden, setHidden] = useState(initialHidden);
  const save = (next: string[]) => {
    setHidden(next);
    document.cookie = next.length
      ? `${HIDE_COLUMNS_COOKIE}=${encodeURIComponent(next.join(","))}; path=/pipeline; max-age=31536000; samesite=lax`
      : `${HIDE_COLUMNS_COOKIE}=; path=/pipeline; max-age=0; samesite=lax`;
  };
  const toggle = (stage: string) => save(hidden.includes(stage) ? hidden.filter((k) => k !== stage) : [...hidden, stage]);
  // From a toast that outlives this render: read the latest list, not the one captured here.
  const show = (stage: string) =>
    setHidden((current) => {
      const next = current.filter((k) => k !== stage);
      document.cookie = next.length
        ? `${HIDE_COLUMNS_COOKIE}=${encodeURIComponent(next.join(","))}; path=/pipeline; max-age=31536000; samesite=lax`
        : `${HIDE_COLUMNS_COOKIE}=; path=/pipeline; max-age=0; samesite=lax`;
      return next;
    });
  return <HiddenColumns value={{ hidden, toggle, show }}>{children}</HiddenColumns>;
}

/** A column on the board; left out of sight while its switch is off. */
export function BoardColumn({ stage, className, children }: { stage: string; className: string; children: ReactNode }) {
  const ctx = useContext(HiddenColumns);
  return <div className={ctx?.hidden.includes(stage) ? `${className} hidden` : className}>{children}</div>;
}

/** One column's switch: on = shown. While it is off, it says how many deals the column holds. */
export function ShowColumnSwitch({ stage, label, count }: { stage: string; label: string; count: number }) {
  const ctx = useContext(HiddenColumns);
  if (!ctx) return null;
  const on = !ctx.hidden.includes(stage);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => ctx.toggle(stage)}
      className="inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-sm text-stone-600 hover:bg-stone-100"
    >
      <span aria-hidden className={`relative inline-flex h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-indigo-600" : "bg-stone-300"}`}>
        <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${on ? "translate-x-4" : ""}`} />
      </span>
      <span>
        {label}
        {!on && count > 0 ? <span className="ml-1 text-stone-500">({count} hidden)</span> : null}
      </span>
    </button>
  );
}
