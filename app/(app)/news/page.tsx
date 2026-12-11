import Link from "next/link";
import { getAiStatus } from "@/lib/aiStatus";
import { getNewsSettings, newsCounts, newsEnabled, newsFeed, newsScanRunning, newsSubjects } from "@/lib/news";
import { hostOf } from "@/lib/newsCore";
import { NEWS_SOURCE } from "@/lib/newsSource";
import { markNewsSeen } from "@/lib/navCounts";
import { checkNewsNow, dismissNewsItem, restoreNewsItem, setNewsEnabled, stopNewsScan } from "@/lib/newsActions";
import PendingButton from "@/components/PendingButton";
import FlashBanner from "@/components/FlashBanner";
import AutoRefresh from "@/components/AutoRefresh";

export const dynamic = "force-dynamic";

export const metadata = { title: "News Feed" };

const smallBtn = "rounded-md border border-stone-300 bg-white px-2.5 py-1 text-xs font-medium text-stone-700 hover:bg-stone-50";

function fmtDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(`${iso.slice(0, 10)}T12:00:00`);
  return isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default async function NewsPage({ searchParams }: { searchParams: Promise<{ saved?: string; dismissed?: string }> }) {
  const { saved, dismissed } = await searchParams;
  const showDismissed = dismissed === "1";
  const ai = await getAiStatus();
  const s = getNewsSettings();
  const running = newsScanRunning();
  const items = newsFeed({ dismissed: showDismissed });
  // Opening the feed clears its "new since last visit" sidebar badge.
  markNewsSeen();
  const counts = newsCounts();
  const subjects = newsSubjects();
  const checked = subjects.filter((x) => x.checkedAt).length;
  // Headlines are screened before they are kept, by whichever AI Settings names.
  const screener = ai.provider === "claude" ? "Claude" : "the AI on this Mac";
  const canScreen = ai.aiUsable;

  return (
    <div className="max-w-3xl space-y-6">
      {running ? <AutoRefresh seconds={20} /> : null}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">📰 News Feed</h1>
          <p className="mt-1 text-sm text-stone-600">
            News about the {subjects.length} people and companies in your CRM,{" "}
            {newsEnabled() ? "looked up once a day" : <b className="font-medium text-amber-800">daily search is off (turn it on below)</b>}. Dismiss what
            you&apos;ve seen; everything else stays here, newest first.
          </p>
        </div>
        <form action={checkNewsNow}>
          <PendingButton
            label={running ? "Looking…" : "Check now"}
            pendingLabel="Starting…"
            pendingNote=""
            className={smallBtn}
            disabled={running || !canScreen}
            disabledLabel={running ? "Looking…" : "Check now"}
          />
        </form>
      </header>

      {saved ? (
        <FlashBanner cleanHref="/news" className="rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-sm text-green-800">
          {saved}
        </FlashBanner>
      ) : null}

      {s.sourceChanged ? (
        <p className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          The News Feed now gets its headlines from {NEWS_SOURCE.name} instead of Claude&apos;s web search, so your
          contacts&apos; names would go to {NEWS_SOURCE.owner} rather than to Anthropic. The daily search is paused
          until you turn it on again below.
        </p>
      ) : null}

      {!canScreen ? (
        <p className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Headlines are screened by {screener} before they reach this feed, and it isn&apos;t available right now
          {ai.provider === "claude" ? " (see “If you use Claude” in the README)" : " (open Ollama, or see Settings)"}.
          Nothing is looked up until it is.
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-stone-500">
        <span>
          {running ? (
            <span className="text-indigo-700">
              <span className="animate-pulse">●</span> {s.progress ?? "Looking…"} — this page refreshes itself.
            </span>
          ) : !canScreen ? (
            <>Daily search needs {screener} (see above).</>
          ) : s.enabled ? (
            <>
              Daily search is on
              {s.lastRunAt ? <> · last run {new Date(s.lastRunAt).toLocaleString()}</> : <> · first run starts within 15 minutes</>}
              {checked < subjects.length ? <> · {subjects.length - checked} not looked up yet</> : null}.
            </>
          ) : (
            <>
              Daily search is off. Turning it on sends each contact&apos;s name with their employer, and each
              company&apos;s name with its industry, to {NEWS_SOURCE.name} ({NEWS_SOURCE.owner}) once a day as a news
              search; &ldquo;Check now&rdquo; does it once.
            </>
          )}
          {s.lastError && !running ? <span className="block text-red-700">Last run had a problem: {s.lastError}</span> : null}
        </span>
        {running ? (
          <form action={stopNewsScan}>
            <button className="underline decoration-dotted underline-offset-2 hover:text-indigo-700">Stop</button>
          </form>
        ) : null}
        <form action={setNewsEnabled} className="flex items-center gap-2">
          <input type="hidden" name="enabled" value={s.enabled ? "off" : "on"} />
          <button className="underline decoration-dotted underline-offset-2 hover:text-indigo-700">
            {s.enabled ? "Pause daily search" : "Turn daily search on"}
          </button>
        </form>
      </div>

      <div className="flex gap-4 border-b border-stone-200 text-sm">
        <Link
          href="/news"
          className={`-mb-px border-b-2 px-1 pb-2 ${!showDismissed ? "border-indigo-600 font-semibold text-stone-900" : "border-transparent text-stone-500 hover:text-stone-800"}`}
        >
          Feed ({counts.open})
        </Link>
        <Link
          href="/news?dismissed=1"
          className={`-mb-px border-b-2 px-1 pb-2 ${showDismissed ? "border-indigo-600 font-semibold text-stone-900" : "border-transparent text-stone-500 hover:text-stone-800"}`}
        >
          Dismissed ({counts.dismissed})
        </Link>
      </div>

      {!items.length ? (
        <p className="rounded-xl border border-stone-200 bg-white p-5 text-sm italic text-stone-500">
          {showDismissed
            ? "Nothing dismissed."
            : !canScreen
              ? `No news yet — the feed needs ${screener} to screen headlines.`
              : running
                ? "No news yet — the first look-up is working through your contacts."
                : !s.lastRunAt
                  ? "No news yet — turn on the daily search above, or click “Check now”."
              : "No news about your contacts right now."}
        </p>
      ) : (
        <ul className="space-y-3">
          {items.map((n) => (
            <li key={n.id} className="group rounded-xl border border-stone-200 bg-white p-4">
              <div className="flex items-start justify-between gap-3">
                <a
                  href={n.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-base font-semibold leading-snug text-stone-900 hover:text-indigo-700 hover:underline"
                >
                  {n.headline}
                </a>
                <form action={showDismissed ? restoreNewsItem : dismissNewsItem} className="shrink-0">
                  <input type="hidden" name="id" value={n.id} />
                  <button
                    title={showDismissed ? "Put back in the feed" : "Dismiss"}
                    aria-label={showDismissed ? "Restore" : "Dismiss"}
                    className={
                      showDismissed
                        ? smallBtn
                        : "rounded-md px-1.5 text-lg leading-none text-stone-500 hover:bg-stone-100 hover:text-stone-700"
                    }
                  >
                    {showDismissed ? "Restore" : "×"}
                  </button>
                </form>
              </div>
              <div className="mt-0.5 text-xs text-stone-500">
                {hostOf(n.url) || "source"}
                {n.published ? <> · {fmtDate(n.published)}</> : null}
              </div>
              {n.summary ? <p className="mt-2 text-sm leading-relaxed text-stone-700">{n.summary}</p> : null}
              {n.about.length ? (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {n.about.map((a) => (
                    <Link
                      key={a.ref}
                      href={a.href}
                      className="rounded-full bg-stone-100 px-2 py-0.5 text-xs text-stone-600 hover:bg-indigo-50 hover:text-indigo-700"
                    >
                      {a.ref.startsWith("c:") ? "▣ " : ""}
                      {a.name}
                    </Link>
                  ))}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <p className="text-xs text-stone-500">
        Headlines come from {NEWS_SOURCE.name}, searched by name with the employer or industry and nothing else.{" "}
        {screener === "Claude" ? "Claude" : "The AI on this Mac"} then drops namesakes, share-price pages and reviews, so
        one should rarely slip through — dismiss it if it does. The lines under a headline are the publisher&apos;s
        own opening words.
      </p>
    </div>
  );
}
