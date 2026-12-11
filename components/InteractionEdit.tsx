"use client";

import { useState, type ReactNode } from "react";
import { updateInteraction } from "@/lib/actions";
import KeepTypedForm from "@/components/KeepTypedForm";

const CHANNELS = ["Call", "Email", "Meeting", "Text", "Zoom"];

/**
 * One entry in a profile's interaction log, with ✎ to correct its date, channel or summary in
 * place. `meta` (date, channel, who) and `remove` (the × delete) are rendered on the
 * server; the entry's text shows until ✎ swaps it for the form.
 */
export default function InteractionEdit({
  id,
  date,
  channel,
  summary,
  label,
  today,
  meta,
  remove,
  children,
}: {
  id: number;
  date: string;
  channel: string | null;
  summary: string;
  /** "Nov 3": for the ✎ button's spoken name. */
  label: string;
  today: string;
  meta: ReactNode;
  remove: ReactNode;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const field = "mt-0.5 w-full rounded border border-stone-300 px-2 py-1 text-sm";
  return (
    <>
      <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
        {meta}
        <span className="ml-auto flex items-baseline">
          {editing ? null : (
            <button
              type="button"
              onClick={() => setEditing(true)}
              aria-label={`Edit the ${label} interaction`}
              title={`Edit the ${label} interaction`}
              className="-m-2 rounded px-3 py-2 text-sm leading-none text-stone-500 hover:bg-indigo-50 hover:text-indigo-700 sm:m-0 sm:px-1.5 sm:py-0"
            >
              ✎
            </button>
          )}
          {remove}
        </span>
      </div>
      {editing ? (
        <KeepTypedForm action={updateInteraction} onSaved={() => setEditing(false)} className="mt-1.5 space-y-2 rounded-lg border border-stone-200 bg-stone-50 p-3">
          <input type="hidden" name="id" value={id} />
          <div className="flex flex-wrap gap-2">
            <label className="text-xs font-medium text-stone-600">
              Date
              <input type="date" name="date" defaultValue={date} max={today} required className={field} />
            </label>
            <label className="min-w-40 flex-1 text-xs font-medium text-stone-600">
              Channel
              <input name="channel" defaultValue={channel ?? ""} list={`channels-${id}`} placeholder="Call, Meeting…" className={field} />
              <datalist id={`channels-${id}`}>
                {CHANNELS.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </label>
          </div>
          <label className="block text-xs font-medium text-stone-600">
            Summary
            <textarea name="summary" defaultValue={summary} required rows={Math.min(10, Math.max(3, summary.split("\n").length + 1))} className={field} />
          </label>
          <div className="flex items-center gap-3">
            <button type="submit" className="rounded bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700">
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)} className="text-xs font-medium text-stone-600 hover:text-stone-900">
              Cancel
            </button>
          </div>
        </KeepTypedForm>
      ) : (
        children
      )}
    </>
  );
}
