"use client";

import { useState, useTransition } from "react";
import { startKeepingWarm } from "@/lib/actions";
import { useToast } from "@/components/Toaster";

/** "＋ Keep warm" beside a name with no cadence: one click puts them on Keep Warm at their status's pace. */
export default function KeepWarmButton({ personId, name }: { personId: number; name: string }) {
  const toast = useToast();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        disabled={pending}
        aria-label={`Keep ${name} warm`}
        onClick={() =>
          start(async () => {
            setError(null);
            const result = await startKeepingWarm(personId);
            if (result?.ok) toast(`✓ ${result.message}`);
            else setError(result?.message ?? "That didn't save. Try again.");
          })
        }
        className="rounded-md border border-stone-300 px-1.5 py-0.5 text-xs font-medium text-indigo-700 hover:border-indigo-400 hover:bg-indigo-50 disabled:cursor-progress disabled:opacity-60"
      >
        {pending ? "Adding…" : "＋ Keep warm"}
      </button>
      {error ? (
        <span role="alert" className="text-xs text-red-700">
          {error}
        </span>
      ) : null}
    </>
  );
}
