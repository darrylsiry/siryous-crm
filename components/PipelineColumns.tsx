"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { HIDE_COLUMNS_COOKIE } from "@/lib/pipelineView";

/**
 * Shows or hides the pipeline board's hideable columns (built-in: Engaged — active, Lost / passed).
 * The wrapper carries data-hide-columns while they are hidden; a hideable column's own class
 * (group-data-[hide-columns]/pipeline:hidden) does the hiding, so the switch answers at once.
 * The choice is kept in a cookie, so the page renders the same way on the next visit.
 */
const HideColumns = createContext<{ hidden: boolean; setHidden: (hidden: boolean) => void } | null>(null);

export function PipelineColumns({ initialHidden, className, children }: { initialHidden: boolean; className?: string; children: ReactNode }) {
  const [hidden, setState] = useState(initialHidden);
  const setHidden = (next: boolean) => {
    setState(next);
    document.cookie = next
      ? `${HIDE_COLUMNS_COOKIE}=1; path=/pipeline; max-age=31536000; samesite=lax`
      : `${HIDE_COLUMNS_COOKIE}=; path=/pipeline; max-age=0; samesite=lax`;
  };
  return (
    <HideColumns value={{ hidden, setHidden }}>
      <div data-hide-columns={hidden ? "" : undefined} className={`group/pipeline ${className ?? ""}`}>
        {children}
      </div>
    </HideColumns>
  );
}

/** The switch itself: on = the columns are shown. `hiddenCount` deals are out of sight while it is off. */
export function ShowColumnsSwitch({ label, hiddenCount }: { label: string; hiddenCount: number }) {
  const ctx = useContext(HideColumns);
  if (!ctx) return null;
  const on = !ctx.hidden;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => ctx.setHidden(on)}
      className="inline-flex items-center gap-2 rounded-lg px-1.5 py-1 text-sm text-stone-600 hover:bg-stone-100"
    >
      <span aria-hidden className={`relative inline-flex h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-indigo-600" : "bg-stone-300"}`}>
        <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${on ? "translate-x-4" : ""}`} />
      </span>
      <span>
        Show {label}
        {!on && hiddenCount > 0 ? <span className="ml-1 text-stone-500">({hiddenCount} hidden)</span> : null}
      </span>
    </button>
  );
}
