"use server";

import { revalidatePath } from "next/cache";
import { cancelRun } from "./progress";

/** The Cancel button on a running draft or brief. */
export async function cancelRunAction(kind: "log" | "intake" | "prep" | "update", id: number) {
  if (!["log", "intake", "prep", "update"].includes(kind) || !Number.isInteger(id)) return;
  cancelRun(kind, id);
  revalidatePath("/", "layout");
}
