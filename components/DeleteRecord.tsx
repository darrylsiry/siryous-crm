"use client";

import { useId, useRef } from "react";
import PendingButton from "@/components/PendingButton";

/**
 * "🗑 Delete…" for a person or company: opens a confirmation step that lists
 * what goes with the record and what's kept (counted by lib/deleteRecords.ts
 * when the page was drawn), says there's no undo, and only then deletes.
 * Cancel is focused first, so Enter or Escape never deletes by accident.
 */
export default function DeleteRecord({
  action,
  name,
  kind,
  removed,
  kept,
  deals,
  restore,
  triggerClassName,
}: {
  /** The delete server action, bound to the record's id. */
  action: () => Promise<void>;
  name: string;
  kind: "person" | "company";
  removed: string[];
  kept: string[];
  deals: { id: number; name: string; stillWith: string | null }[];
  /** Where the backups are (or that there are none): components/ProfileParts.tsx RestoreNote. */
  restore: React.ReactNode;
  triggerClassName?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const it = kind === "person" ? "them" : "it";
  return (
    <>
      <button
        type="button"
        onClick={() => dialog.current?.showModal()}
        className={
          triggerClassName ??
          "inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-600 hover:border-red-300 hover:bg-red-50 hover:text-red-700"
        }
      >
        🗑 Delete…
      </button>
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-xl border border-stone-200 bg-white p-0 text-stone-800 shadow-xl backdrop:bg-stone-900/40"
      >
        <form action={action} className="space-y-4 p-5 text-sm">
          <h2 id={titleId} className="text-lg font-bold tracking-tight">
            Delete {name}?
          </h2>
          <div>
            <p className="font-medium text-stone-800">Deleted with {it}:</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-stone-700">
              <li>the {kind === "person" ? "profile" : "company profile"}</li>
              {removed.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
          {kept.length || deals.length ? (
            <div>
              <p className="font-medium text-stone-800">Kept:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5 text-stone-700">
                {kept.map((line) => (
                  <li key={line}>{line}</li>
                ))}
                {deals.length ? (
                  <li>
                    {deals.length === 1 ? "1 deal" : `${deals.length} deals`} on the Pipeline, no longer linked to {it}:
                    <ul className="mt-0.5 list-[circle] pl-5">
                      {deals.map((d) => (
                        <li key={d.id}>
                          <span className="font-medium">{d.name}</span>
                          <span className="text-stone-500">{d.stillWith ? ` (stays with ${d.stillWith})` : " (no person or company left on it)"}</span>
                        </li>
                      ))}
                    </ul>
                  </li>
                ) : null}
              </ul>
            </div>
          ) : null}
          <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-900">
            <strong>This can&apos;t be undone.</strong> {restore}
          </p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              autoFocus
              onClick={() => dialog.current?.close()}
              className="rounded-lg border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
            >
              Cancel
            </button>
            <PendingButton
              label={`Delete ${name}`}
              pendingLabel="Deleting…"
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
            />
          </div>
        </form>
      </dialog>
    </>
  );
}
