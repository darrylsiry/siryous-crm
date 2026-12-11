"use client";

import { useTransition } from "react";
import { setOpportunityStage } from "@/lib/actions";
import { useToast } from "@/components/Toaster";
import { useHiddenColumns } from "@/components/PipelineColumns";

type Stage = { key: string; label: string; icon: string; column: boolean };

/**
 * A deal's stage: choosing one saves it straight away. On the Pipeline board, when the deal's new
 * place is out of sight (a hidden column, or the closed list under the board), a toast says where
 * it went, with "Show it".
 */
export default function StageSelect({ id, stage, stages }: { id: number; stage: string; stages: Stage[] }) {
  const toast = useToast();
  const board = useHiddenColumns();
  const [pending, start] = useTransition();
  return (
    <select
      name="stage"
      defaultValue={stage}
      disabled={pending}
      aria-label="Stage (saves when changed)"
      onChange={(e) => {
        const key = e.currentTarget.value;
        const fd = new FormData();
        fd.set("id", String(id));
        fd.set("stage", key);
        start(async () => {
          const result = await setOpportunityStage(fd);
          if (!result?.ok) {
            toast(result?.message ?? "The stage didn't save. Try again.");
            return;
          }
          if (!board) return;
          const to = stages.find((s) => s.key === key);
          if (to && to.column && board.hidden.includes(key)) {
            toast(`✓ ${result.message} — that column is hidden.`, [
              {
                label: "Show it",
                run: () => {
                  board.show(key);
                  // After the column renders again.
                  setTimeout(() => document.getElementById(`opp-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
                },
              },
            ]);
          } else if (to && !to.column) {
            toast(`✓ ${result.message} — listed under the board.`, [
              {
                label: "Show it",
                run: () => {
                  const fold = document.getElementById("closed");
                  if (fold instanceof HTMLDetailsElement) fold.open = true;
                  document.getElementById(`opp-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
                },
              },
            ]);
          }
        });
      }}
      className="rounded border border-stone-300 bg-white px-1.5 py-1 text-xs text-stone-700 disabled:opacity-60"
    >
      {stages.map((s) => (
        <option key={s.key} value={s.key}>
          {s.icon} {s.label}
        </option>
      ))}
    </select>
  );
}
