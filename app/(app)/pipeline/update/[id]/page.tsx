import Link from "next/link";
import { notFound } from "next/navigation";
import type { ProgressEvent } from "@/lib/ai";
import { claudeAvailable } from "@/lib/ai";
import { getAiStatus } from "@/lib/aiStatus";
import { localStamp } from "@/lib/dates.mjs";
import { CANCELLED_UPDATE, typicalRunSeconds } from "@/lib/progress";
import { getUpdate, getUpdateSettings, updateRecipients } from "@/lib/pipelineUpdate";
import { deletePipelineUpdate, draftPipelineUpdate, retryPipelineUpdate, startPipelineUpdate } from "@/lib/pipelineUpdateActions";
import ActivityFeed from "@/components/ActivityFeed";
import AiRouteNote from "@/components/AiRouteNote";
import AiStatusBanner from "@/components/AiStatusBanner";
import AutoRefresh from "@/components/AutoRefresh";
import ConfirmButton from "@/components/ConfirmButton";
import CopyButton from "@/components/CopyButton";
import ErrorExplain from "@/components/ErrorExplain";
import FeedRecap from "@/components/FeedRecap";
import PendingButton from "@/components/PendingButton";

export const dynamic = "force-dynamic";

export const metadata = { title: "Pipeline update" };

const smallBtn = "rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-sm font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-60";
const mainBtn = "rounded-lg bg-indigo-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60";

export default async function PipelineUpdateView({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const u = getUpdate(Number(id));
  if (!u) notFound();
  const back = (
    <Link href="/pipeline/update" className="text-xs text-stone-500 hover:text-indigo-600">
      ← Pipeline update
    </Link>
  );

  if (u.status === "analyzing") {
    let events: ProgressEvent[] = [];
    try {
      events = u.progress ? (JSON.parse(u.progress) as ProgressEvent[]) : [];
    } catch {}
    return (
      <div className="max-w-3xl space-y-4">
        <header>
          {back}
          <h1 className="mt-1 text-2xl font-bold tracking-tight">✉ Writing your pipeline update…</h1>
        </header>
        <ActivityFeed
          kind="update"
          id={u.id}
          title="Pipeline update"
          subtitle="The AI is writing the opening paragraph"
          initialEvents={events}
          typicalSecs={typicalRunSeconds("update")}
        />
      </div>
    );
  }

  const ai = await getAiStatus();
  const remove = (
    <form action={deletePipelineUpdate.bind(null, u.id)}>
      <ConfirmButton label="Delete" confirm="Delete this update from the CRM? A Gmail draft already made stays in Gmail." />
    </form>
  );

  if (u.status === "error") {
    return (
      <div className="max-w-3xl space-y-4">
        <div className="flex items-center justify-between gap-3">
          {back}
          {remove}
        </div>
        <h1 className="text-2xl font-bold tracking-tight">
          {u.error === CANCELLED_UPDATE ? "This update was cancelled" : "The update couldn’t be written"}
        </h1>
        <ErrorExplain error={u.error} />
        <AiStatusBanner />
        <form action={retryPipelineUpdate.bind(null, u.id)}>
          <PendingButton label="Try again" pendingLabel="Starting…" disabled={!ai.aiUsable} />
        </form>
        <FeedRecap progress={u.progress} />
      </div>
    );
  }

  const to = updateRecipients(getUpdateSettings());
  const claude = claudeAvailable();
  const drafting = u.draft_status === "drafting";

  return (
    <div className="max-w-3xl space-y-4">
      {drafting ? <AutoRefresh seconds={5} /> : null}
      <AiStatusBanner />
      <div className="flex flex-wrap items-center justify-between gap-3">
        {back}
        <div className="flex flex-wrap items-center gap-2">
          <form action={startPipelineUpdate}>
            <PendingButton label="Write a fresh one" pendingLabel="Starting…" className={smallBtn} disabled={!ai.aiUsable} />
          </form>
          {remove}
        </div>
      </div>

      <header>
        <h1 className="text-2xl font-bold tracking-tight">{u.subject}</h1>
        <p className="mt-1 text-sm text-stone-500">
          {u.origin === "weekly" ? "Weekly update" : "Written on request"} · {localStamp(u.created_at)}
        </p>
      </header>

      <section className="space-y-2 rounded-xl border border-stone-200 bg-white p-4">
        {u.draft_status === "drafted" ? (
          <p className="text-sm text-green-800">
            ✓ Saved to your Gmail drafts {localStamp(u.drafted_at)}
            {u.draft_to ? `, addressed to ${u.draft_to}` : " with no recipient yet"}.{" "}
            {u.draft_url ? (
              <a href={u.draft_url} target="_blank" rel="noopener noreferrer" className="font-medium underline">
                Open it in Gmail ↗
              </a>
            ) : (
              "Open Gmail's Drafts to review and send it."
            )}
          </p>
        ) : drafting ? (
          <p className="animate-pulse text-sm text-stone-600">Saving it to your Gmail drafts… this usually takes under a minute.</p>
        ) : (
          <>
            {u.draft_status === "error" ? (
              <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                The Gmail draft wasn&apos;t made: {u.draft_error}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <form action={draftPipelineUpdate.bind(null, u.id)}>
                <PendingButton
                  label={u.draft_status === "error" ? "Try saving to Gmail again" : "Save to Gmail drafts"}
                  pendingLabel="Starting…"
                  className={mainBtn}
                  disabled={!claude}
                  disabledLabel="Needs Claude for Gmail"
                />
              </form>
              <CopyButton text={`${u.subject}\n\n${u.body ?? ""}`} label="Copy the text" className={smallBtn} />
            </div>
            <p className="text-xs text-stone-500">
              {to.length ? `The draft will be addressed to ${to.join(", ")}. ` : "No “To” address is set, so the draft will have no recipient. "}
              <Link href="/pipeline/update#settings" className="underline">
                Change
              </Link>
              . Claude&apos;s Gmail connector saves it, so the text goes to Anthropic and to Gmail; it is never sent.
            </p>
          </>
        )}
        {u.draft_status === "drafted" ? (
          <div className="flex flex-wrap items-center gap-3 pt-1">
            <CopyButton text={`${u.subject}\n\n${u.body ?? ""}`} label="Copy the text" className={smallBtn} />
            <form action={draftPipelineUpdate.bind(null, u.id)}>
              <PendingButton label="Save another draft" pendingLabel="Starting…" className={smallBtn} disabled={!claude} disabledLabel="Needs Claude for Gmail" />
            </form>
          </div>
        ) : null}
      </section>

      <article className="rounded-xl border border-stone-200 bg-white p-6">
        <p className="border-b border-stone-100 pb-3 text-sm text-stone-500">
          Subject: <span className="font-medium text-stone-800">{u.subject}</span>
        </p>
        <div className="whitespace-pre-wrap pt-4 text-[0.95rem] leading-relaxed text-stone-800">{u.body}</div>
      </article>
      {/* Once saved, the text has been to Gmail: "nothing left this Mac" would no longer be true. */}
      {u.draft_status !== "drafted" && !drafting ? <AiRouteNote progress={u.progress} /> : null}
    </div>
  );
}
