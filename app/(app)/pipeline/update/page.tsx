import Link from "next/link";
import { getAiStatus } from "@/lib/aiStatus";
import { claudeAvailable } from "@/lib/ai";
import { localStamp } from "@/lib/dates.mjs";
import { DAY_NAMES, DEFAULT_AUDIENCE, getUpdateSettings, recentUpdates, updateStateWord, WEEKLY_HOUR } from "@/lib/pipelineUpdate";
import { saveUpdateSettings } from "@/lib/pipelineUpdateActions";
import KeepTypedForm from "@/components/KeepTypedForm";
import PendingButton from "@/components/PendingButton";
import AutoRefresh from "@/components/AutoRefresh";
import AiStatusBanner from "@/components/AiStatusBanner";

export const dynamic = "force-dynamic";

export const metadata = { title: "Pipeline update" };

const h2 = "text-base font-semibold text-stone-800";
const label = "block text-sm font-medium text-stone-700";
const input = "mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-indigo-400 focus:outline-none";
const hint = "mt-1 block text-xs font-normal text-stone-500";

export default async function PipelineUpdatePage() {
  const s = getUpdateSettings();
  const ai = await getAiStatus();
  const claude = claudeAvailable();
  const updates = recentUpdates();
  const busy = updates.some((u) => u.status === "analyzing" || u.draft_status === "drafting");

  return (
    <div className="max-w-3xl space-y-6">
      {busy ? <AutoRefresh seconds={10} /> : null}
      <header>
        <Link href="/pipeline" className="text-xs text-stone-500 hover:text-indigo-600">
          ← Pipeline
        </Link>
        <h1 className="mt-1 text-2xl font-bold tracking-tight">✉ Pipeline update</h1>
        <p className="mt-1 text-sm text-stone-600">
          A short email on where your pipeline stands, written for someone outside your work. The AI writes the opening paragraph (where it
          ran is shown under the result); what changed since last week and the deals in each stage come straight from the CRM. It is saved to
          your Gmail as a draft, never sent.
        </p>
      </header>

      <AiStatusBanner />

      <KeepTypedForm action={saveUpdateSettings} className="space-y-4">
        <section id="settings" className="scroll-mt-4 space-y-4 rounded-xl border border-stone-200 bg-white p-5">
          <h2 className={h2}>The email</h2>
          <label className={label}>
            To
            <input name="to" defaultValue={s.to} placeholder="name@example.com" className={input} />
            <span className={hint}>Who the draft is addressed to (several: separate with commas). Leave it empty to fill it in in Gmail.</span>
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className={label}>
              Greeting
              <input name="greeting" defaultValue={s.greeting} placeholder="Hi," className={input} />
            </label>
            <label className={label}>
              Sign-off
              <input name="signoff" defaultValue={s.signoff} placeholder="Your name" className={input} />
            </label>
          </div>
          <label className={label}>
            Who reads it
            <input name="audience" defaultValue={s.audience} placeholder={DEFAULT_AUDIENCE} className={input} />
            <span className={hint}>
              The AI writes the paragraph for this reader, in plain words: for example &ldquo;my partner, who isn&rsquo;t in this industry&rdquo;.
            </span>
          </label>
          <label className="flex items-start gap-2.5 text-sm">
            <input type="checkbox" name="details" value="1" defaultChecked={s.details} className="mt-1" />
            <span>
              Under each deal, include its value and next step
              <span className={hint}>Off, each deal is one line: its name and who it&rsquo;s with. These come from your own notes on the Pipeline, so read them as a stranger would.</span>
            </span>
          </label>
          <label className="flex items-start gap-2.5 text-sm">
            <input type="checkbox" name="weekly" value="1" defaultChecked={s.weekly} className="mt-1" />
            <span>
              Save a new update to Gmail drafts every week, on{" "}
              <select name="day" defaultValue={s.day} aria-label="Day of the week" className="rounded-md border border-stone-300 px-1.5 py-0.5 text-sm">
                {DAY_NAMES.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
              <span className={hint}>
                From {WEEKLY_HOUR} a.m. that day, or as soon as the CRM is running after it. The paragraph is written on this Mac unless you chose
                Claude in Settings (the weekly run never switches to Claude by itself); Claude&rsquo;s Gmail connector then saves the email as a
                draft, so its text goes to Anthropic and to Gmail.
                {!claude ? " Claude isn't installed on this Mac, so the weekly update will be written here but can't be saved to Gmail." : ""}
              </span>
            </span>
          </label>
          {/* Save comes first, so Enter in a field saves rather than starting a two-minute AI run. */}
          <div className="flex flex-wrap items-center gap-3 border-t border-stone-100 pt-4">
            <PendingButton
              label="Save"
              pendingLabel="Saving…"
              className="rounded-lg border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-60"
            />
            <button
              type="submit"
              name="then"
              value="write"
              disabled={!ai.aiUsable}
              title={ai.aiUsable ? undefined : "The AI isn't available right now — see the notice above."}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {ai.aiUsable ? "Save and write an update now" : "AI is off — see above"}
            </button>
            <p className="text-sm text-stone-600">Takes a minute or two. You&rsquo;ll see it before anything goes to Gmail.</p>
          </div>
        </section>
      </KeepTypedForm>

      <section className="rounded-xl border border-stone-200 bg-white">
        <h2 className={`${h2} border-b border-stone-100 px-5 py-3`}>Updates so far</h2>
        <ul className="divide-y divide-stone-100 px-5">
          {updates.map((u) => {
            const w = updateStateWord(u);
            return (
              <li key={u.id} className="flex items-baseline justify-between gap-3 py-2.5 text-sm">
                <Link href={`/pipeline/update/${u.id}`} className="min-w-0 truncate font-medium text-stone-800 hover:text-indigo-700">
                  {u.subject ?? "Pipeline update"}
                </Link>
                <span className="shrink-0 text-xs text-stone-500">
                  {u.origin === "weekly" ? "weekly · " : ""}
                  {localStamp(u.created_at)} · <span className={w.tone}>{w.text}</span>
                </span>
              </li>
            );
          })}
          {!updates.length ? <li className="py-4 text-sm italic text-stone-500">None yet.</li> : null}
        </ul>
      </section>
    </div>
  );
}
