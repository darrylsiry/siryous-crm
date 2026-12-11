"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { after } from "next/server";
import { getDb } from "./db";
import { setSetting } from "./settings";
import { abortRun } from "./progress";
import { parseRecipients } from "./gmailDraft";
import type { FormResult } from "./actions";
import { DEFAULT_AUDIENCE, DEFAULT_GREETING, draftUpdate, getUpdate, newUpdateRow, updateInProgress, writeUpdate } from "./pipelineUpdate";

/** ✉ Pipeline update: write a new one now (or open the one already being written). */
export async function startPipelineUpdate() {
  const running = updateInProgress();
  if (running) redirect(`/pipeline/update/${running.id}`);
  const id = newUpdateRow("manual");
  after(() => writeUpdate(id));
  redirect(`/pipeline/update/${id}`);
}

export async function retryPipelineUpdate(id: number) {
  const db = getDb();
  const changed = db
    .prepare(`UPDATE pipeline_updates SET status='analyzing', error=NULL, progress=NULL WHERE id=? AND status='error'`)
    .run(id).changes;
  if (changed) after(() => writeUpdate(id));
  redirect(`/pipeline/update/${id}`);
}

/** Save to Gmail drafts, in the background; the page refreshes until it's done. */
export async function draftPipelineUpdate(id: number) {
  const row = getUpdate(id);
  if (row?.status === "ready" && row.draft_status !== "drafting") {
    getDb().prepare(`UPDATE pipeline_updates SET draft_status='drafting', draft_error=NULL WHERE id=?`).run(id);
    after(() => draftUpdate(id));
  }
  redirect(`/pipeline/update/${id}`);
}

export async function deletePipelineUpdate(id: number) {
  abortRun("update", id);
  getDb().prepare(`DELETE FROM pipeline_updates WHERE id=?`).run(id);
  revalidatePath("/pipeline/update");
  redirect("/pipeline/update");
}

export async function saveUpdateSettings(_prev: FormResult, formData: FormData): Promise<FormResult> {
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const to = str("to");
  try {
    parseRecipients(to);
  } catch (err) {
    return { ok: false, message: `The “To” address wasn't accepted: ${err instanceof Error ? err.message : String(err)}` };
  }
  const day = Number(str("day"));
  if (!Number.isInteger(day) || day < 0 || day > 6) return { ok: false, message: "Choose a day of the week." };
  const audience = str("audience").slice(0, 300);
  setSetting("update.to", to || null);
  setSetting("update.greeting", str("greeting") && str("greeting") !== DEFAULT_GREETING ? str("greeting").slice(0, 120) : null);
  setSetting("update.signoff", str("signoff").slice(0, 200) || null);
  setSetting("update.audience", audience && audience !== DEFAULT_AUDIENCE ? audience : null);
  setSetting("update.day", String(day));
  setSetting("update.details", formData.get("details") ? "on" : null);
  setSetting("update.weekly", formData.get("weekly") ? "on" : null);
  revalidatePath("/pipeline");
  revalidatePath("/pipeline/update");
  // "Save and write an update now": write it with the settings just saved.
  if (formData.get("then") === "write") await startPipelineUpdate();
  return { ok: true, message: formData.get("weekly") ? "Saved. The weekly update is on." : "Saved." };
}
