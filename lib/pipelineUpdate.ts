/**
 * Pipeline update: a short plain-language email about where the pipeline
 * stands, for someone outside the business (Pipeline → ✉ Pipeline update).
 *
 * The email is mostly built here, from the database: what changed since last
 * week's update (each update keeps a snapshot of every deal's stage) and the
 * open deals stage by stage. The local model writes only the opening
 * paragraph. An update can be saved to Gmail as a draft (lib/gmailDraft.ts),
 * never sent; once the weekly update is turned on, the background loop writes
 * one and saves the draft on the chosen day.
 *
 * Settings: update.to, update.greeting, update.signoff, update.audience,
 * update.details ("on": each deal's value and next step too), update.weekly
 * ("on"), update.day (0 = Sunday … 6 = Saturday).
 */
import { getDb, KINDS, STAGES } from "./db";
import { allOpportunities, dealQuietDays } from "./queries";
import { claudeBin, fenced, withinBudget } from "./ai";
import { RunCancelled } from "./llm";
import { createGmailDraft, parseRecipients } from "./gmailDraft";
import { runWithProgress } from "./progress";
import { loadOwner } from "./owner.mjs";
import { getAiSettings, getSetting } from "./settings";
import { shared } from "./serverState";
import { todayLocal } from "./dates.mjs";

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const DEFAULT_AUDIENCE = "someone close to me who isn't in this line of work";
export const DEFAULT_GREETING = "Hi,";
/** Friday. */
export const DEFAULT_DAY = 5;
/** The weekly update is written from this hour (local) on its day. */
export const WEEKLY_HOUR = 8;
export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface UpdateSettings {
  /** Recipients, comma-separated as typed; "" for a draft with no recipient yet. */
  to: string;
  greeting: string;
  signoff: string;
  audience: string;
  /** Each deal's value and next step under its name (the owner's working notes, so off unless chosen). */
  details: boolean;
  weekly: boolean;
  day: number;
}

export function getUpdateSettings(): UpdateSettings {
  const day = Number(getSetting("update.day"));
  return {
    to: getSetting("update.to") ?? "",
    greeting: getSetting("update.greeting") ?? DEFAULT_GREETING,
    signoff: getSetting("update.signoff") ?? (loadOwner().configured ? loadOwner().ownerFirstName : ""),
    audience: getSetting("update.audience") ?? DEFAULT_AUDIENCE,
    details: getSetting("update.details") === "on",
    weekly: getSetting("update.weekly") === "on",
    day: Number.isInteger(day) && day >= 0 && day <= 6 && getSetting("update.day") !== null ? day : DEFAULT_DAY,
  };
}

/** The recipients as a list (an unreadable saved value counts as none: the draft is still made). */
export function updateRecipients(s: UpdateSettings = getUpdateSettings()): string[] {
  try {
    return parseRecipients(s.to);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const atNoon = (d: string) => new Date(`${d}T12:00:00`);
const ymd = (d: Date) => d.toLocaleDateString("sv-SE");

/** The Monday of the week holding `date` (YYYY-MM-DD, local). Pure. */
export function weekStartOf(date: string): string {
  const d = atNoon(date);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return ymd(d);
}

/** When the weekly update for the week starting `weekStart` is due: `day` at WEEKLY_HOUR, local. Pure. */
export function weeklyDueAt(weekStart: string, day: number): Date {
  const d = atNoon(weekStart);
  d.setDate(d.getDate() + ((day + 6) % 7));
  d.setHours(WEEKLY_HOUR, 0, 0, 0);
  return d;
}

/** "December 8" */
export function longDate(date: string): string {
  return atNoon(date).toLocaleDateString("en-US", { month: "long", day: "numeric" });
}

// ---------------------------------------------------------------------------
// The deals, and what changed
// ---------------------------------------------------------------------------

/** A deal as the snapshot stores it. */
export interface DealState {
  id: number;
  name: string;
  stage: string;
}

export interface UpdateDeal extends DealState {
  kind: string;
  person: string | null;
  company: string | null;
  person_id: number | null;
  company_id: number | null;
  value: string | null;
  next: string | null;
  priority: number;
  quiet: number | null;
}

export type Change =
  | { type: "new"; name: string; to: string }
  | { type: "ahead" | "back" | "reopened" | "closed"; name: string; from: string; to: string };

/** Every deal now, open or closed. */
export function currentDeals(today = todayLocal()): UpdateDeal[] {
  return allOpportunities().map((o) => ({
    id: o.id,
    name: o.name,
    stage: o.stage,
    kind: o.kind,
    person: o.person_name,
    company: o.company_name,
    person_id: o.person_id,
    company_id: o.company_id,
    value: o.value_note,
    next: o.next_step,
    priority: o.priority,
    quiet: STAGES[o.stage]?.open ? dealQuietDays(o, today) : null,
  }));
}

const isOpen = (stage: string) => STAGES[stage]?.open ?? false;
const order = (stage: string) => STAGES[stage]?.order ?? 0;

/**
 * What changed between the last update's snapshot and now: deals that are
 * new and open, moved ahead or back between open stages, closed (won, lost,
 * on hold) or reopened. A deal created already closed, or deleted, isn't
 * news. Pure.
 */
export function pipelineChanges(prev: DealState[], now: DealState[]): Change[] {
  const before = new Map(prev.map((d) => [d.id, d]));
  const out: Change[] = [];
  for (const d of now) {
    const was = before.get(d.id);
    if (!was) {
      if (isOpen(d.stage)) out.push({ type: "new", name: d.name, to: d.stage });
      continue;
    }
    if (was.stage === d.stage) continue;
    const from = was.stage;
    if (isOpen(from) && isOpen(d.stage)) out.push({ type: order(d.stage) > order(from) ? "ahead" : "back", name: d.name, from, to: d.stage });
    else if (isOpen(d.stage)) out.push({ type: "reopened", name: d.name, from, to: d.stage });
    else out.push({ type: "closed", name: d.name, from, to: d.stage });
  }
  const rank = { closed: 0, ahead: 1, new: 2, reopened: 3, back: 4 };
  return out.sort((a, b) => rank[a.type] - rank[b.type]);
}

const stageLabel = (k: string) => STAGES[k]?.label ?? k;

/** One change as a line of the email. */
export function changeLine(c: Change): string {
  switch (c.type) {
    case "new":
      return `New: ${c.name} (${stageLabel(c.to)})`;
    case "ahead":
      return `Moved ahead: ${c.name} — ${stageLabel(c.from)} → ${stageLabel(c.to)}`;
    case "back":
      return `Moved back: ${c.name} — ${stageLabel(c.from)} → ${stageLabel(c.to)}`;
    case "reopened":
      return `Back on: ${c.name} — now ${stageLabel(c.to)}`;
    case "closed":
      return `${stageLabel(c.to)}: ${c.name}`;
  }
}

/** Who a deal is with, in words: "Jane Doe at Acme", "Acme", or null. */
function withWhom(d: Pick<UpdateDeal, "person" | "company">): string | null {
  if (d.person && d.company) return `${d.person} at ${d.company}`;
  return d.person ?? d.company ?? null;
}

const clean = (s: string | null | undefined, max = 200) => {
  const t = (s ?? "").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** The open deals, most advanced stage first; within a stage, separate kinds (jobs) last, then by priority. */
export function openByStage(deals: UpdateDeal[]): { stage: string; deals: UpdateDeal[] }[] {
  const open = deals.filter((d) => isOpen(d.stage));
  return Object.entries(STAGES)
    .filter(([, s]) => s.open)
    .sort((a, b) => b[1].order - a[1].order)
    .map(([stage]) => ({
      stage,
      deals: open
        .filter((d) => d.stage === stage)
        .sort(
          (a, b) =>
            Number(KINDS[a.kind]?.separate ?? false) - Number(KINDS[b.kind]?.separate ?? false) || a.priority - b.priority || a.name.localeCompare(b.name)
        ),
    }))
    .filter((g) => g.deals.length);
}

/**
 * One deal as email lines: its name, the kind for a separate kind (a job), and
 * who it's with; with `details`, its value and next step on the lines below.
 */
function dealLines(d: UpdateDeal, details: boolean): string[] {
  const kind = KINDS[d.kind];
  const who = withWhom(d);
  const lines = [`• ${clean(d.name, 120)}${kind?.separate ? ` (${kind.label.toLowerCase()})` : ""}${who ? `, with ${who}` : ""}`];
  if (!details) return lines;
  if (d.value) lines.push(`  Value: ${clean(d.value, 100).replace(/\.?$/, ".")}`);
  if (d.next) lines.push(`  Next: ${clean(d.next, 160).replace(/\.?$/, ".")}`);
  return lines;
}

/** The email body: greeting, the model's paragraph, what changed, the open deals by stage, a count of the rest, sign-off. Pure. */
export function buildUpdateBody(o: {
  greeting: string;
  overview: string;
  signoff: string;
  changes: Change[];
  prevDate: string | null;
  deals: UpdateDeal[];
  details?: boolean;
}): string {
  const parts: string[] = [];
  if (o.greeting.trim()) parts.push(o.greeting.trim());
  parts.push(o.overview.trim());
  if (o.prevDate && o.changes.length) {
    parts.push([`WHAT CHANGED SINCE ${longDate(o.prevDate).toUpperCase()}`, ...o.changes.map((c) => `• ${changeLine(c)}`)].join("\n"));
  }
  const groups = openByStage(o.deals);
  if (groups.length) {
    parts.push("WHERE THINGS STAND");
    for (const g of groups) {
      parts.push([`${stageLabel(g.stage)} (${g.deals.length})`, ...g.deals.flatMap((d) => dealLines(d, o.details ?? false))].join("\n"));
    }
  }
  const closedCounts = Object.entries(STAGES)
    .filter(([, s]) => !s.open)
    .map(([k, s]) => ({ label: s.label, n: o.deals.filter((d) => d.stage === k).length }))
    .filter((c) => c.n);
  if (closedCounts.length) parts.push(`Not active: ${closedCounts.map((c) => `${c.n} ${c.label.toLowerCase()}`).join(", ")}.`);
  if (o.signoff.trim()) parts.push(o.signoff.trim());
  return parts.join("\n\n");
}

export function updateSubject(weekStart: string): string {
  return `Pipeline update — week of ${longDate(weekStart)}`;
}

// ---------------------------------------------------------------------------
// The paragraph (local model)
// ---------------------------------------------------------------------------

interface Activity {
  date: string;
  deal: string;
  who: string;
  summary: string;
}

/** Contact logged in the last `days` days with a deal's person or company, newest first. */
export function recentDealActivity(deals: UpdateDeal[], today = todayLocal(), days = 7): Activity[] {
  // A person or company with an open deal and a closed one: the note is about the open one.
  const ordered = [...deals.filter((d) => isOpen(d.stage)), ...deals.filter((d) => !isOpen(d.stage))];
  if (!ordered.length) return [];
  const since = ymd(new Date(atNoon(today).getTime() - days * DAY_MS));
  const rows = getDb()
    .prepare(
      `SELECT i.date, i.summary, i.person_id, i.company_id, p.name AS person, c.name AS company
       FROM interactions i
       LEFT JOIN people p ON p.id = i.person_id
       LEFT JOIN companies c ON c.id = i.company_id
       WHERE i.date >= ? AND i.date GLOB '[0-9][0-9][0-9][0-9]-*'
       ORDER BY i.date DESC, i.id DESC LIMIT 200`
    )
    .all(since) as { date: string; summary: string; person_id: number | null; company_id: number | null; person: string | null; company: string | null }[];
  const out: Activity[] = [];
  for (const r of rows) {
    const deal = ordered.find((d) => (r.person_id && d.person_id === r.person_id) || (r.company_id && d.company_id === r.company_id));
    if (!deal) continue;
    out.push({ date: r.date.slice(0, 10), deal: deal.name, who: r.person ?? r.company ?? "", summary: clean(r.summary, 300) });
  }
  return out;
}

export function buildOverviewPrompt(o: {
  audience: string;
  deals: UpdateDeal[];
  changes: Change[];
  prevDate: string | null;
  activity: Activity[];
  today: string;
}): string {
  const O = loadOwner();
  const budget = Math.floor(getAiSettings().numCtx * 4 * 0.45);
  const open = o.deals.filter((d) => isOpen(d.stage));
  const dealText = withinBudget(
    open,
    (d) =>
      [
        stageLabel(d.stage),
        clean(d.name, 120),
        KINDS[d.kind]?.label ?? d.kind,
        withWhom(d) ?? "nobody linked",
        d.value ? `value: ${clean(d.value, 80)}` : null,
        d.next ? `next: ${clean(d.next, 140)}` : "no next step",
        d.quiet == null ? "no contact logged" : `last contact ${d.quiet} days ago`,
        d.priority === 1 ? "high priority" : null,
      ]
        .filter(Boolean)
        .join(" | "),
    (d) => d.priority * 10 - order(d.stage),
    Math.floor(budget * 0.55),
    (n) => `(${n} more open deals not listed)`
  );
  const activityText = withinBudget(
    o.activity,
    (a) => `${a.date} | ${a.deal} | ${a.who} | ${a.summary}`,
    () => 0,
    Math.floor(budget * 0.35),
    (n) => `(${n} older notes not listed)`
  );
  const changeText = o.prevDate
    ? o.changes.length
      ? o.changes.map(changeLine)
      : ["(no deal changed stage)"]
    : ["(this is the first update, so there's nothing to compare with)"];
  const closed = o.deals.filter((d) => !isOpen(d.stage));
  const separate = Object.values(KINDS)
    .filter((k) => k.separate)
    .map((k) => `"${k.label}"`);
  const kindNote = separate.length
    ? ` Deals of the kind ${separate.join(" or ")} are about ${O.possessive} own next role (a job search), not work for a client; say so plainly if you mention them.`
    : "";
  const data = [
    `OPEN DEALS (${open.length}; stage | deal | kind | with | value | next step | last contact):`,
    ...(dealText.length ? dealText : ["(none)"]),
    "",
    `CHANGES SINCE THE LAST UPDATE${o.prevDate ? ` (${o.prevDate})` : ""}:`,
    ...changeText,
    "",
    "CONTACT LOGGED IN THE LAST 7 DAYS ON THESE DEALS (date | deal | who | note):",
    ...(activityText.length ? activityText : ["(none logged)"]),
    "",
    `NOT ACTIVE: ${closed.length} deals (won, lost or on hold).`,
  ].join("\n");
  return `You are helping ${O.ownerName} write a short weekly note about ${O.possessive} work pipeline (${O.practiceIntro}). The note goes to ${o.audience}. Today is ${longDate(o.today)}.

Write ONE short paragraph of three to five sentences, in the first person as ${O.first}: warm, plain and matter-of-fact, the way you'd explain it at dinner. The reader isn't in this line of work, so no jargon, no sales terms ("pipeline stage", "scoping", "pre-sales"), and no acronyms. Cover the overall picture (how much is live, what looks closest to turning into paid work or an offer), what changed or happened this week, what to expect next, and one honest note on anything slow or uncertain. Mention at most three deals by name. A list of every deal follows your paragraph in the email, so don't list them.${kindNote}

Use only the facts below. Never invent amounts, dates, names, outcomes or odds, and don't promise results. No greeting, no sign-off, no headings, no bullet points and no Markdown: reply with the paragraph only.

${fenced("PIPELINE DATA", data)}`;
}

/** The model's paragraph as plain text: no Markdown, no wrapping quotes, no "Here's…" preamble. Pure. */
export function cleanOverview(text: string): string {
  let t = text.replace(/\r\n?/g, "\n").trim();
  t = t.replace(/^(here(?:'s| is)[^\n]*:)\s*\n+/i, "");
  t = t.replace(/^#+\s.*\n+/, "");
  t = t.replace(/\*\*|__|`/g, "").replace(/^\s*[-*•]\s+/gm, "");
  t = t.replace(/^["“](.*)["”]$/s, "$1");
  return t
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean)
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Writing an update, and saving its draft
// ---------------------------------------------------------------------------

export interface UpdateRow {
  id: number;
  origin: "manual" | "weekly";
  week_start: string;
  status: "analyzing" | "ready" | "error";
  error: string | null;
  progress: string | null;
  subject: string | null;
  body: string | null;
  snapshot: string | null;
  draft_status: "drafting" | "drafted" | "error" | null;
  draft_error: string | null;
  draft_url: string | null;
  draft_to: string | null;
  drafted_at: string | null;
  attempts: number;
  last_attempt_at: string | null;
  created_at: string;
}

/** Where an update is, in words, with its colour: "In Gmail drafts", "Saving to Gmail…", "Gmail draft failed"… */
export function updateStateWord(u: Pick<UpdateRow, "status" | "draft_status">): { text: string; tone: string } {
  if (u.status === "analyzing") return { text: "Writing…", tone: "text-stone-500" };
  if (u.status === "error") return { text: "Couldn't be written", tone: "text-red-700" };
  if (u.draft_status === "drafted") return { text: "In Gmail drafts", tone: "text-green-700" };
  if (u.draft_status === "drafting") return { text: "Saving to Gmail…", tone: "text-stone-500" };
  if (u.draft_status === "error") return { text: "Gmail draft failed", tone: "text-amber-700" };
  return { text: "Ready · not in Gmail yet", tone: "text-stone-600" };
}

export function getUpdate(id: number): UpdateRow | undefined {
  return getDb().prepare(`SELECT * FROM pipeline_updates WHERE id=?`).get(id) as UpdateRow | undefined;
}

export function recentUpdates(limit = 12): UpdateRow[] {
  return getDb().prepare(`SELECT * FROM pipeline_updates ORDER BY id DESC LIMIT ?`).all(limit) as UpdateRow[];
}

/** The update being written right now, if any (only one at a time). */
export function updateInProgress(): UpdateRow | undefined {
  return getDb().prepare(`SELECT * FROM pipeline_updates WHERE status='analyzing' ORDER BY id DESC LIMIT 1`).get() as UpdateRow | undefined;
}

export function newUpdateRow(origin: "manual" | "weekly", today = todayLocal()): number {
  return Number(
    getDb().prepare(`INSERT INTO pipeline_updates (origin, week_start, status) VALUES (?, ?, 'analyzing')`).run(origin, weekStartOf(today)).lastInsertRowid
  );
}

/** The snapshot of the last update written before this week: what "changed since" compares with. */
function previousSnapshot(weekStart: string): { date: string; deals: DealState[] } | null {
  const row = getDb()
    .prepare(
      `SELECT created_at, snapshot FROM pipeline_updates
       WHERE status='ready' AND snapshot IS NOT NULL AND week_start < ? ORDER BY id DESC LIMIT 1`
    )
    .get(weekStart) as { created_at: string; snapshot: string } | undefined;
  if (!row) return null;
  try {
    const deals = JSON.parse(row.snapshot);
    if (!Array.isArray(deals)) return null;
    // created_at is UTC from SQLite; the local date it was written on.
    return { date: ymd(new Date(`${row.created_at.replace(" ", "T")}Z`)), deals };
  } catch {
    return null;
  }
}

/**
 * Write update `id`: gather the deals, have the local model write the
 * paragraph, build the email. Never throws: a failure is recorded on the row.
 * `fallback: false` keeps the paragraph on this Mac even if Settings allow
 * Claude (the weekly run: nobody is watching it).
 */
export async function writeUpdate(id: number, opts: { fallback?: boolean } = {}): Promise<boolean> {
  const db = getDb();
  db.prepare(`UPDATE pipeline_updates SET attempts = attempts + 1, last_attempt_at = datetime('now') WHERE id=?`).run(id);
  try {
    const row = getUpdate(id);
    if (!row) return false;
    const today = todayLocal();
    const s = getUpdateSettings();
    const deals = currentDeals(today);
    const prev = previousSnapshot(row.week_start);
    const changes = prev ? pipelineChanges(prev.deals, deals) : [];
    const open = deals.filter((d) => isOpen(d.stage));
    let overview: string;
    if (!open.length && !changes.length) {
      overview = "There's nothing active in my pipeline right now.";
    } else {
      const prompt = buildOverviewPrompt({ audience: s.audience, deals, changes, prevDate: prev?.date ?? null, activity: recentDealActivity(deals, today), today });
      overview = cleanOverview(
        await runWithProgress("update", id, prompt, {
          timeoutMs: 420_000,
          fallback: opts.fallback,
          stillWanted: () => getUpdate(id)?.status === "analyzing",
        })
      );
      if (!overview) throw new Error("The AI returned an empty paragraph.");
    }
    const body = buildUpdateBody({ greeting: s.greeting, overview, signoff: s.signoff, changes, prevDate: prev?.date ?? null, deals, details: s.details });
    const snapshot = JSON.stringify(deals.map(({ id, name, stage }) => ({ id, name, stage })));
    db.prepare(`UPDATE pipeline_updates SET status='ready', error=NULL, subject=?, body=?, snapshot=? WHERE id=? AND status='analyzing'`).run(
      updateSubject(row.week_start),
      body,
      snapshot,
      id
    );
    return getUpdate(id)?.status === "ready";
  } catch (err) {
    // A cancelled update already says so (lib/progress.ts cancelRun).
    if (err instanceof RunCancelled) return false;
    const msg = err instanceof Error ? err.message : String(err);
    db.prepare(`UPDATE pipeline_updates SET status='error', error=? WHERE id=? AND status='analyzing'`).run(msg, id);
    return false;
  }
}

/** Save update `id` to Gmail as a draft, to the recipients in Settings. Never throws. */
export async function draftUpdate(id: number): Promise<boolean> {
  const db = getDb();
  const row = getUpdate(id);
  if (!row || row.status !== "ready" || !row.subject || !row.body) return false;
  const to = updateRecipients();
  db.prepare(
    `UPDATE pipeline_updates SET draft_status='drafting', draft_error=NULL, attempts = attempts + 1, last_attempt_at=datetime('now') WHERE id=?`
  ).run(id);
  try {
    if (!claudeBin()) throw new Error("Saving to Gmail needs Claude Code with the Gmail connector, and Claude isn't installed on this Mac. Copy the text instead.");
    const made = await createGmailDraft({ to, subject: row.subject, body: row.body });
    db.prepare(`UPDATE pipeline_updates SET draft_status='drafted', draft_url=?, draft_to=?, drafted_at=datetime('now') WHERE id=?`).run(
      made.url,
      to.join(", "),
      id
    );
    return true;
  } catch (err) {
    db.prepare(`UPDATE pipeline_updates SET draft_status='error', draft_error=? WHERE id=?`).run(err instanceof Error ? err.message : String(err), id);
    return false;
  }
}

// ---------------------------------------------------------------------------
// The weekly run (started from instrumentation.ts)
// ---------------------------------------------------------------------------

/** A failed weekly step is tried again after this long, with at most MAX_ATTEMPTS steps (writing and saving) in all. */
const RETRY_AFTER_MS = 2 * 3_600_000;
const MAX_ATTEMPTS = 4;

/**
 * What the weekly run should do now, given this week's weekly update (or
 * none): write it, save its draft, or nothing. Pure.
 */
export function weeklyStep(
  now: Date,
  s: Pick<UpdateSettings, "weekly" | "day">,
  row: Pick<UpdateRow, "status" | "draft_status" | "attempts" | "last_attempt_at"> | null
): "write" | "draft" | null {
  if (!s.weekly) return null;
  const weekStart = weekStartOf(ymd(now));
  if (now < weeklyDueAt(weekStart, s.day)) return null;
  if (!row) return "write";
  const failed = row.status === "error" || (row.status === "ready" && row.draft_status === "error");
  const unfinished = row.status === "ready" && row.draft_status === null;
  if (!failed && !unfinished) return null;
  if (row.attempts >= MAX_ATTEMPTS) return null;
  const last = row.last_attempt_at ? Date.parse(`${row.last_attempt_at.replace(" ", "T")}Z`) : NaN;
  if (failed && Number.isFinite(last) && now.getTime() - last < RETRY_AFTER_MS) return null;
  return row.status === "error" ? "write" : "draft";
}

const state = shared("pipelineUpdate", () => ({ running: false, loopTimer: null as NodeJS.Timeout | null }));

/** One look at the clock: write and save this week's update if it's due. */
export async function weeklyTick(now = new Date()): Promise<void> {
  if (state.running) return;
  const s = getUpdateSettings();
  const weekStart = weekStartOf(ymd(now));
  const db = getDb();
  let row = db.prepare(`SELECT * FROM pipeline_updates WHERE origin='weekly' AND week_start=? ORDER BY id DESC LIMIT 1`).get(weekStart) as UpdateRow | undefined;
  const step = weeklyStep(now, s, row ?? null);
  if (!step) return;
  state.running = true;
  try {
    let id = row?.id;
    if (step === "write") {
      if (!id) id = newUpdateRow("weekly", ymd(now));
      else db.prepare(`UPDATE pipeline_updates SET status='analyzing', error=NULL, progress=NULL WHERE id=?`).run(id);
      if (!(await writeUpdate(id, { fallback: false }))) return;
    }
    row = getUpdate(id!);
    if (row?.status === "ready") {
      const ok = await draftUpdate(row.id);
      console.log(`[update] weekly pipeline update ${ok ? "saved to Gmail drafts" : `written; the Gmail draft failed: ${getUpdate(row.id)?.draft_error}`}`);
    }
  } finally {
    state.running = false;
  }
}

/** Every 15 minutes: is this week's update due? */
export function startPipelineUpdateLoop(): void {
  if (state.loopTimer) return;
  const tick = () =>
    weeklyTick().catch((err) => {
      state.running = false;
      console.error("[update] weekly pipeline update failed:", err);
    });
  state.loopTimer = setInterval(tick, 15 * 60_000);
  state.loopTimer.unref();
  setTimeout(tick, 90_000).unref();
}
