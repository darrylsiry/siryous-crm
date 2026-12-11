import type Database from "better-sqlite3";
import { getDb } from "./db";
import { extractJson, fenced, runModel } from "./ai";
import { getAiStatus } from "./aiStatus";
import { getSetting, setSetting } from "./settings";
import { shared } from "./serverState";
import {
  buildScreenPrompt,
  headlineKey,
  inWindow,
  localDay,
  lookbackDays,
  MAX_CANDIDATES,
  MAX_NEW_PER_SUBJECT,
  mentionsSubject,
  newsQuery,
  notNews,
  parseKeep,
  sinceDay,
  toNewsItem,
  urlKey,
  type Headline,
  type NewsItemIn,
  type NewsSubject,
} from "./newsCore";
import { feedIsStub, fetchHeadlines, NEWS_SOURCE, NewsSourceRefused } from "./newsSource";

/**
 * News Feed: once a day the CRM asks a news index (lib/newsSource.ts) for
 * dated headlines about every person and company in the roster, one at a
 * time, and the AI on this Mac screens what comes back (namesakes, share-price
 * pages, reviews). No model searches the web and none sees the index's
 * answer with a tool in hand. Items are kept until dismissed; a dismissed
 * story is remembered so it never comes back.
 *
 * Settings: news.enabled ("on" / "off"; off until the owner turns it on),
 * news.source (the index that choice was made for), news.last_run_at,
 * news.last_error, news.progress (while a scan runs) and news.stop (set to end
 * a running scan before its next look-up).
 */

/** A subject is due once its last check is this old (a little under a day, so the daily run doesn't drift later). */
const DUE_AFTER_MS = 22 * 3_600_000;
/** Stop a scan after this many failed look-ups in a row (no network, an index that has changed…). */
const MAX_FAILS_IN_A_ROW = 3;
/** After a scheduled scan that checked nobody, wait this long before the next, doubling each time up to a day. */
const FIRST_BACKOFF_MS = 3_600_000;
/** Between look-ups, so a few hundred contacts are a trickle of requests to the index, not a burst. */
const PAUSE_MS = 1500;
/** A headline the screening step turned down is remembered this long, so it isn't screened again every day. */
const SKIPPED_KEPT_DAYS = 60;

/**
 * When the background loop may scan again after `failures` scans in a row
 * that checked nobody (a cause that persists, such as an index turning
 * requests away, mustn't be retried every 15 minutes). Pure.
 */
export function newsRetryAt(failures: number, lastFailedAt: number): number {
  if (failures <= 0) return 0;
  return lastFailedAt + Math.min(FIRST_BACKOFF_MS * 2 ** (failures - 1), DUE_AFTER_MS);
}

/** Whether the background loop is waiting out a backoff (news.fail_streak / news.failed_at). "Check now" ignores it. */
export function newsBackingOff(now = Date.now()): boolean {
  const failures = Number(getSetting("news.fail_streak")) || 0;
  const at = Date.parse(getSetting("news.failed_at") ?? "");
  return failures > 0 && Number.isFinite(at) && now < newsRetryAt(failures, at);
}

export interface NewsSettings {
  enabled: boolean;
  /**
   * The daily check was turned on when the feed worked another way (Claude's
   * web search), so it is waiting for the owner to turn it on again.
   */
  sourceChanged: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  progress: string | null;
}

/**
 * The daily check sends every contact's name and employer to the news index,
 * so it is opt-in, and the choice is tied to that index: only an explicit "on"
 * made for the index in use counts. An "on" from when Claude searched the web
 * (or for any other index) is not consent to this one.
 */
export function newsEnabled(): boolean {
  return getSetting("news.enabled") === "on" && getSetting("news.source") === NEWS_SOURCE.id;
}

/** The owner's choice, recorded with the index it was made for. */
export function setNewsEnabledSetting(on: boolean): void {
  setSetting("news.enabled", on ? "on" : "off");
  if (on) setSetting("news.source", NEWS_SOURCE.id);
}

export function getNewsSettings(): NewsSettings {
  return {
    enabled: newsEnabled(),
    sourceChanged: getSetting("news.enabled") === "on" && getSetting("news.source") !== NEWS_SOURCE.id,
    lastRunAt: getSetting("news.last_run_at"),
    lastError: getSetting("news.last_error"),
    progress: getSetting("news.progress"),
  };
}

function joinContext(parts: (string | null | undefined)[]): string {
  return parts
    .map((p) => (p ?? "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(", ")
    .slice(0, 260);
}

/** Every roster person and company, with when each was last looked up. */
export function newsSubjects(db: Database.Database = getDb()): NewsSubject[] {
  const checks = new Map(
    (db.prepare(`SELECT kind, subject_id, checked_at FROM news_checks`).all() as { kind: string; subject_id: number; checked_at: string }[]).map(
      (r) => [`${r.kind}:${r.subject_id}`, r.checked_at]
    )
  );
  const people = db
    .prepare(
      // The linked company only: the free-text company note is the owner's own words and stays here.
      `SELECT p.id, p.slug, p.name, p.role_title, p.location, c.name AS company
       FROM people p LEFT JOIN companies c ON c.id = p.company_id ORDER BY p.name`
    )
    .all() as { id: number; slug: string; name: string; role_title: string | null; location: string | null; company: string | null }[];
  const companies = db
    .prepare(`SELECT id, slug, name, industry, hq, website FROM companies ORDER BY name`)
    .all() as { id: number; slug: string; name: string; industry: string | null; hq: string | null; website: string | null }[];
  // Contacts at each company, so a story about a big organisation can be tied to someone you know there.
  const contactsAt = new Map<number, string[]>();
  for (const r of db.prepare(`SELECT company_id, name FROM people WHERE company_id IS NOT NULL ORDER BY name`).all() as {
    company_id: number;
    name: string;
  }[]) {
    const list = contactsAt.get(r.company_id) ?? [];
    if (list.length < 3) list.push(r.name);
    contactsAt.set(r.company_id, list);
  }
  return [
    ...companies.map((c) => ({
      ref: `c:${c.slug}`,
      kind: "company" as const,
      id: c.id,
      name: c.name,
      context: joinContext([
        c.industry,
        c.hq,
        c.website?.replace(/^https?:\/\/(www\.)?/, "").replace(/\/.*$/, ""),
        contactsAt.has(c.id) ? `contacts: ${contactsAt.get(c.id)!.join(" / ")}` : null,
      ]),
      checkedAt: checks.get(`c:${c.id}`) ?? null,
      industry: c.industry,
    })),
    ...people.map((p) => ({
      ref: `p:${p.slug}`,
      kind: "person" as const,
      id: p.id,
      name: p.name,
      context: joinContext([p.role_title && p.company ? `${p.role_title} at ${p.company}` : (p.role_title ?? p.company), p.location]),
      checkedAt: checks.get(`p:${p.id}`) ?? null,
      employer: p.company,
    })),
  ];
}

export function dueSubjects(all: NewsSubject[], now = Date.now()): NewsSubject[] {
  return all.filter((s) => !s.checkedAt || now - new Date(s.checkedAt).getTime() >= DUE_AFTER_MS);
}

/** Insert new stories; a story already stored (same URL, or same headline) just gains the extra subjects. Returns how many were new. */
export function storeNewsItems(db: Database.Database, items: NewsItemIn[]): number {
  const byUrl = db.prepare(`SELECT id, about FROM news_items WHERE url_key=?`);
  const byHeadline = db.prepare(`SELECT id, about FROM news_items WHERE headline_key=? ORDER BY id DESC LIMIT 1`);
  const setAbout = db.prepare(`UPDATE news_items SET about=? WHERE id=?`);
  const insert = db.prepare(
    `INSERT INTO news_items (url, url_key, headline, headline_key, source, summary, published, about) VALUES (?,?,?,?,?,?,?,?)`
  );
  let added = 0;
  db.transaction(() => {
    for (const it of items) {
      const hk = headlineKey(it.headline);
      const existing = (byUrl.get(urlKey(it.url)) ?? (hk.length >= 20 ? byHeadline.get(hk) : undefined)) as
        | { id: number; about: string }
        | undefined;
      if (existing) {
        const about = new Set<string>(parseRefs(existing.about));
        const before = about.size;
        for (const r of it.about) about.add(r);
        if (about.size !== before) setAbout.run(JSON.stringify([...about]), existing.id);
        continue;
      }
      insert.run(it.url, urlKey(it.url), it.headline, hk, it.source, it.summary, it.published, JSON.stringify(it.about));
      added++;
    }
  })();
  return added;
}

export function parseRefs(json: string | null): string[] {
  try {
    const v = json ? JSON.parse(json) : [];
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

function markChecked(db: Database.Database, s: NewsSubject, at: string): void {
  db.prepare(
    `INSERT INTO news_checks (kind, subject_id, checked_at) VALUES (?,?,?)
     ON CONFLICT(kind, subject_id) DO UPDATE SET checked_at=excluded.checked_at`
  ).run(kindKey(s), s.id, at);
}

const kindKey = (s: NewsSubject) => (s.kind === "person" ? "p" : "c");

/**
 * The headlines worth putting to the screening step for one subject: dated
 * inside the window, naming the subject, not plainly something other than
 * news, and neither already in the feed for this subject (dismissed counts)
 * nor turned down for it before.
 */
export function newsCandidates(db: Database.Database, s: NewsSubject, listed: Headline[], since: string, today: string): Headline[] {
  const byUrl = db.prepare(`SELECT about FROM news_items WHERE url_key=?`);
  const byHeadline = db.prepare(`SELECT about FROM news_items WHERE headline_key=? ORDER BY id DESC LIMIT 1`);
  const skipped = db.prepare(`SELECT 1 FROM news_skipped WHERE url_key=? AND kind=? AND subject_id=?`);
  const seen = new Set<string>();
  const out: Headline[] = [];
  for (const h of listed) {
    if (!inWindow(h, since, today) || notNews(s, h) || !mentionsSubject(s, h)) continue;
    const uk = urlKey(h.url);
    const hk = headlineKey(h.title);
    if (seen.has(uk) || seen.has(`h:${hk}`)) continue;
    seen.add(uk);
    seen.add(`h:${hk}`);
    const stored = (byUrl.get(uk) ?? (hk.length >= 20 ? byHeadline.get(hk) : undefined)) as { about: string } | undefined;
    if (stored && parseRefs(stored.about).includes(s.ref)) continue;
    if (skipped.get(uk, kindKey(s), s.id)) continue;
    out.push(h);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

function markSkipped(db: Database.Database, s: NewsSubject, turnedDown: Headline[]): void {
  const add = db.prepare(`INSERT OR IGNORE INTO news_skipped (url_key, kind, subject_id) VALUES (?,?,?)`);
  db.transaction(() => {
    for (const h of turnedDown) add.run(urlKey(h.url), kindKey(s), s.id);
  })();
}

// ---------------------------------------------------------------------------
// A scan
// ---------------------------------------------------------------------------

export interface ScanResult {
  /** People and companies looked up. */
  searched: number;
  added: number;
  error: string | null;
  /** The owner paused or stopped it before everyone had been looked up. */
  stopped: boolean;
}

/** Ask a running scan to stop before its next look-up. Cleared when the next scan starts. */
export function requestNewsStop(): void {
  setSetting("news.stop", "1");
}

const state = shared("news", () => ({ scanning: null as Promise<ScanResult> | null, loopTimer: null as NodeJS.Timeout | null }));

export function newsScanRunning(): boolean {
  return state.scanning !== null;
}

/**
 * Look for news about the subjects that are due (all of them when `force`).
 * Concurrent callers share the running scan.
 */
export function runNewsScan(force = false): Promise<ScanResult> {
  if (state.scanning) return state.scanning;
  state.scanning = scanInner(force).finally(() => {
    state.scanning = null;
    setSetting("news.progress", null);
    setSetting("news.stop", null);
  });
  return state.scanning;
}

/** The screening step can't run at all, so the scan ends at once rather than failing one subject at a time. */
class ScreeningDown extends Error {}

/**
 * Why the screening step can't run right now, or null when it can. Asked
 * before anything is looked up: without it nothing could be kept, and every
 * look-up would send a contact's name to the index for nothing. A scan nobody
 * started by hand never switches to Claude (runModel's `fallback`), so for
 * that one only the configured AI counts.
 */
async function screeningUnavailable(force: boolean): Promise<string | null> {
  const ai = await getAiStatus();
  const localOk = ai.ollama.ok && ai.model.ok;
  const usable = ai.provider === "claude" ? ai.claude.ok : localOk || (force && ai.fallbackToClaude && ai.claude.ok);
  if (usable) return null;
  return ai.provider === "claude"
    ? "Headlines are screened by Claude (your choice in Settings), and the Claude tool isn't installed, so nothing was looked up."
    : "Headlines are screened by the AI on this Mac, which isn't available (open Ollama, or see Settings), so nothing was looked up and no names were sent.";
}

/** Which of these headlines are news about this subject (positions in `candidates`). */
async function screen(s: NewsSubject, candidates: Headline[], force: boolean): Promise<number[]> {
  let text: string;
  try {
    text = await runModel(buildScreenPrompt(s, candidates, fenced), { json: true, timeoutMs: 180_000, fallback: force });
  } catch (err) {
    throw new ScreeningDown(err instanceof Error ? err.message : String(err));
  }
  return parseKeep(extractJson(text), candidates.length);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function scanInner(force: boolean): Promise<ScanResult> {
  const db = getDb();
  const result: ScanResult = { searched: 0, added: 0, error: null, stopped: false };
  setSetting("news.stop", null);
  const all = newsSubjects(db);
  const due = force ? all : dueSubjects(all);
  if (!due.length) return result;
  let lastError = await screeningUnavailable(force);
  if (!lastError) {
    db.prepare(`DELETE FROM news_skipped WHERE skipped_at < datetime('now', ?)`).run(`-${SKIPPED_KEPT_DAYS} days`);
    let failsInARow = 0;
    for (let i = 0; i < due.length; i++) {
      // Each look-up sends another contact's name to the index, so a pause or stop takes effect before the next one.
      if (getSetting("news.stop") || (!force && !newsEnabled())) {
        result.stopped = true;
        break;
      }
      const s = due[i];
      setSetting("news.progress", `Looking up ${i + 1} of ${due.length} people and companies`);
      const now = new Date();
      try {
        const days = lookbackDays(s.checkedAt, now);
        const listed = await fetchHeadlines(newsQuery(s), days);
        const candidates = newsCandidates(db, s, listed, sinceDay(days, now), localDay(now));
        if (candidates.length) {
          const keep = new Set(await screen(s, candidates, force));
          const kept = candidates.filter((_, n) => keep.has(n)).slice(0, MAX_NEW_PER_SUBJECT);
          result.added += storeNewsItems(db, kept.map((h) => toNewsItem(s.ref, h)));
          markSkipped(db, s, candidates.filter((_, n) => !keep.has(n)));
        }
        markChecked(db, s, now.toISOString());
        result.searched++;
        failsInARow = 0;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // By position, never by name: this goes to the server log.
        console.error(`[news] look-up ${i + 1}/${due.length} failed: ${lastError}`);
        if (err instanceof NewsSourceRefused || err instanceof ScreeningDown || ++failsInARow >= MAX_FAILS_IN_A_ROW) break;
      }
      if (!feedIsStub() && i < due.length - 1) await sleep(PAUSE_MS);
    }
  }
  result.error = lastError;
  if (result.searched) setSetting("news.last_run_at", new Date().toISOString());
  setSetting("news.last_error", lastError);
  // A scan that checked nobody counts toward the backoff; one that checked anyone ends it.
  if (result.searched) {
    setSetting("news.fail_streak", null);
    setSetting("news.failed_at", null);
  } else if (lastError) {
    setSetting("news.fail_streak", String((Number(getSetting("news.fail_streak")) || 0) + 1));
    setSetting("news.failed_at", new Date().toISOString());
  }
  return result;
}

// ---------------------------------------------------------------------------
// Background loop (started from instrumentation.ts)
// ---------------------------------------------------------------------------

/** Every 15 minutes: if News Feed is on and anyone is due, run a scan. */
export function startNewsLoop(): void {
  if (state.loopTimer) return;
  setSetting("news.progress", null); // a scan cut off by a restart
  const tick = async () => {
    try {
      if (!getNewsSettings().enabled || state.scanning) return;
      if (newsBackingOff()) return;
      if (!dueSubjects(newsSubjects()).length) return;
      const r = await runNewsScan();
      console.log(`[news] looked up ${r.searched}, ${r.added} new item(s)${r.error ? ` — ${r.error}` : ""}`);
    } catch (err) {
      console.error("[news] scan failed:", err);
    }
  };
  state.loopTimer = setInterval(tick, 15 * 60_000);
  state.loopTimer.unref();
  setTimeout(tick, 60_000).unref();
}

// ---------------------------------------------------------------------------
// Reading the feed
// ---------------------------------------------------------------------------

export interface NewsFeedItem {
  id: number;
  url: string;
  headline: string;
  source: string | null;
  summary: string | null;
  published: string | null;
  found_at: string;
  dismissed_at: string | null;
  about: { ref: string; name: string; href: string }[];
}

/** The feed, newest story first. `dismissed` shows the dismissed ones instead. */
export function newsFeed({ dismissed = false, limit = 300 }: { dismissed?: boolean; limit?: number } = {}): NewsFeedItem[] {
  const db = getDb();
  const names = new Map<string, { name: string; href: string }>();
  for (const r of db.prepare(`SELECT slug, name FROM people`).all() as { slug: string; name: string }[])
    names.set(`p:${r.slug}`, { name: r.name, href: `/people/${r.slug}` });
  for (const r of db.prepare(`SELECT slug, name FROM companies`).all() as { slug: string; name: string }[])
    names.set(`c:${r.slug}`, { name: r.name, href: `/companies/${r.slug}` });
  const rows = db
    .prepare(
      `SELECT * FROM news_items WHERE dismissed_at IS ${dismissed ? "NOT NULL" : "NULL"}
       ORDER BY COALESCE(published, substr(found_at,1,10)) DESC, id DESC LIMIT ?`
    )
    .all(limit) as (Omit<NewsFeedItem, "about"> & { about: string })[];
  return rows.map((r) => ({
    ...r,
    about: parseRefs(r.about)
      .map((ref) => (names.has(ref) ? { ref, ...names.get(ref)! } : null))
      .filter((x): x is { ref: string; name: string; href: string } => x !== null),
  }));
}

export function newsCounts(): { open: number; dismissed: number } {
  const r = getDb()
    .prepare(`SELECT SUM(dismissed_at IS NULL) AS open, SUM(dismissed_at IS NOT NULL) AS dismissed FROM news_items`)
    .get() as { open: number | null; dismissed: number | null };
  return { open: r.open ?? 0, dismissed: r.dismissed ?? 0 };
}
