/**
 * The Dashboard's Ask bar: a plain conversation with the local model (the
 * one chosen in Settings), optionally holding CRM data pulled for that
 * conversation: the records of whoever it names (lib/chatRecords.ts), a
 * directory of every name, and the standing lists (deals, to-dos, who is due
 * a touch, recent contact).
 *
 * Nothing here writes to the database, and nothing leaves the machine: the
 * route (app/api/chat/route.ts) calls the local model directly, never the
 * Claude fallback.
 */
import { STAGES, KINDS } from "./db";
import { dealQuietDays, followUps, recentInteractions } from "./queries";
import { directoryLines, loadWorld, mentionLines, namedRecords, nothingShown, oneLine, sharedNameNotes, writeNamed } from "./chatRecords";
import { fenced, withinBudget } from "./ai";
import { getAiSettings } from "./settings";
import { loadOwner } from "./owner.mjs";
import { todayLocal } from "./dates.mjs";
import type { ChatTurn } from "./llm";

/** One line of the answer stream (NDJSON) from app/api/chat/route.ts, read by components/AskBar.tsx. */
export type AskEvent =
  | { t: "status"; label: string }
  | { t: "thinking"; text: string }
  | { t: "token"; text: string }
  | { t: "done"; model: string; secs: number; read?: string[] }
  | { t: "error"; message: string };

/** A turn as the browser sends it: only the owner's questions and the model's answers. */
export interface AskTurn {
  role: "user" | "assistant";
  content: string;
}

/** The CRM data's share of the context window. */
const CRM_SHARE = 0.4;
/** Characters kept free for the answer (about 1,500 tokens). */
const ANSWER_RESERVE_CHARS = 6000;
/** Of the CRM data: at most this much for the records a conversation names, for mentions elsewhere, and for the directory. */
const NAMED_SHARE = 0.5;
const MENTIONS_SHARE = 0.1;
const DIRECTORY_SHARE = 0.16;

/** The CRM data for one conversation, and the names of the records opened for it. */
export interface CrmContext {
  snapshot: string;
  read: string[];
}

/**
 * The CRM data sent with a conversation, within `budgetChars`:
 *  - a directory of every company and the people at it;
 *  - the standing lists: deals, to-dos that are late or due soon, replies
 *    being waited on, who is due a touch, and recent contact;
 *  - the records of the people and companies the conversation names, looked
 *    up across the whole CRM, and other records that mention the question's
 *    words (last, nearest the question).
 * Each part keeps its most pressing lines when the budget runs short; the
 * standing lists get whatever the named records leave.
 */
export function crmContext(turns: AskTurn[] = [], budgetChars = Math.floor(getAiSettings().numCtx * 4 * CRM_SHARE)): CrmContext {
  const today = todayLocal();
  const world = loadWorld(today);
  const section = (title: string, lines: string[], empty: string) => [title, ...(lines.length ? lines : [empty]), ""].join("\n");

  const question = [...turns].reverse().find((t) => t.role === "user")?.content ?? "";
  const named = namedRecords(turns, world);
  const shown = nothingShown();
  const written = writeNamed(named, world, named.length ? Math.floor(budgetChars * NAMED_SHARE) : 0, shown);
  const blocks = written.blocks;
  // Two records under one name are said to be two: "Acme (2 records)".
  const read = [...new Set(written.read)].map((name) => {
    const n = written.read.filter((x) => x === name).length;
    return n > 1 ? `${name} (${n} records)` : name;
  });
  const mentions = question ? mentionLines(question, named, world, Math.floor(budgetChars * MENTIONS_SHARE), shown) : [];
  const unsure = sharedNameNotes(question, written.opened, world);
  const lookedUp = [
    blocks.length
      ? `RECORDS NAMED IN THIS CONVERSATION (matched on names across the whole CRM; long ones are shortened):\n\n${blocks.join("\n\n")}\n`
      : unsure.length
        ? "RECORDS NAMED IN THIS CONVERSATION:\n"
        : "RECORDS NAMED IN THIS CONVERSATION:\n(no person or company in the CRM has a name that appears in this conversation)\n",
    unsure.length ? `${unsure.join("\n")}\n` : "",
    mentions.length ? section("OTHER RECORDS THAT MENTION A WORD FROM THE LATEST QUESTION (kind, then where the word appears):", mentions, "") : "",
  ]
    .filter(Boolean)
    .join("\n");

  const directory = section(
    `EVERY COMPANY IN THE CRM (${world.companies.length}) AND THE PEOPLE AT IT (${world.people.length} people in all) (company (status): people):`,
    directoryLines(world, Math.floor(budgetChars * DIRECTORY_SHARE)),
    "(the CRM is empty)"
  );

  const left = Math.max(0, budgetChars - lookedUp.length - directory.length);
  const share = (part: number) => Math.floor(left * part);

  const deals = world.deals.filter((o) => STAGES[o.stage]?.open);
  const dealLines = withinBudget(
    deals,
    (o) => {
      const quiet = dealQuietDays(o, today);
      const who = [o.person_name, o.company_name].filter(Boolean).join(", ") || "nobody linked";
      return [
        `${o.priority === 1 ? "★ " : ""}${oneLine(o.name, 90)}`,
        STAGES[o.stage]?.label ?? o.stage,
        KINDS[o.kind]?.label ?? o.kind,
        who,
        o.value_note ? `value: ${oneLine(o.value_note, 60)}` : null,
        o.next_step ? `next: ${oneLine(o.next_step, 120)}` : "no next step",
        quiet == null ? "no contact logged" : `last contact ${quiet}d ago`,
      ]
        .filter(Boolean)
        .join(" | ");
    },
    (o) => o.priority * 10 - (STAGES[o.stage]?.order ?? 0),
    share(0.32),
    (n) => `(${n} more open deals not listed)`
  );
  const closed = world.deals.filter((o) => !STAGES[o.stage]?.open);
  const closedLines = withinBudget(
    closed,
    (o) => [oneLine(o.name, 90), STAGES[o.stage]?.label ?? o.stage, [o.person_name, o.company_name].filter(Boolean).join(", ") || null].filter(Boolean).join(" | "),
    (o) => -Date.parse(o.updated_at || "1970-01-01"),
    share(0.05),
    (n) => `(${n} more not listed)`
  );

  const actions = world.actions;
  const soon = new Date(`${today}T12:00:00`);
  soon.setDate(soon.getDate() + 14);
  const horizon = soon.toLocaleDateString("sv-SE");
  const mine = actions.filter(
    (a) => a.bucket_raw !== "awaiting" && (a.bucket === "overdue" || (a.due_date && a.due_date <= horizon) || (!a.due_date && a.bucket === "this_week"))
  );
  const todoLine = (a: (typeof actions)[number]) =>
    [
      oneLine(a.title, 120),
      a.due_date ? (a.due_date < today ? `was due ${a.due_date} (late)` : `due ${a.due_date}`) : "no date",
      [a.person_name, a.company_name].filter(Boolean).join(", ") || null,
    ]
      .filter(Boolean)
      .join(" | ");
  const todoLines = withinBudget(mine, todoLine, (a) => (a.due_date ? Date.parse(a.due_date) / 86_400_000 : 1e9), share(0.19), (n) => `(${n} more to-dos not listed)`);
  const waiting = actions.filter((a) => a.bucket_raw === "awaiting");
  const waitingLines = withinBudget(waiting, todoLine, () => 0, share(0.09), (n) => `(${n} more not listed)`);

  const due = followUps().filter((f) => f.days_over != null && f.days_over > 0);
  const touchLines = withinBudget(
    due,
    (f) =>
      [
        f.name,
        f.company_name,
        f.days_over != null && f.days_over >= 9999 ? "no touch logged" : `${f.days_over}d overdue for a touch`,
        f.next_action ? `next: ${oneLine(f.next_action, 100)}` : null,
      ]
        .filter(Boolean)
        .join(" | "),
    (f) => -(f.days_over ?? 0),
    share(0.12),
    (n) => `(${n} more people due a touch not listed)`
  );

  // Those already written out under a named record aren't repeated here.
  const recent = recentInteractions(25).filter((i) => !shown.interactions.has(i.id));
  const recentLines = withinBudget(
    recent,
    (i) => [i.date, [i.person_name, i.company_name].filter(Boolean).join(", ") || "—", i.channel, oneLine(i.summary, 200)].filter(Boolean).join(" | "),
    () => 0,
    share(0.23),
    (n) => `(${n} older interactions not listed)`
  );

  const snapshot = [
    directory,
    section("OPEN DEALS (name | stage | kind | with | value | next step | last contact):", dealLines, "(none)"),
    ...(closed.length ? [section("DEALS NO LONGER OPEN (name | how it ended | with):", closedLines, "")] : []),
    section("TO-DOS LATE OR DUE IN THE NEXT TWO WEEKS (title | due | who):", todoLines, "(none)"),
    section("WAITING ON OTHERS (asked of them | nudge date | who):", waitingLines, "(none)"),
    section("PEOPLE DUE A TOUCH (name | company | how late | next step):", touchLines, "(none)"),
    section("LATEST INTERACTIONS ACROSS THE CRM, NEWEST FIRST (date | who | channel | summary):", recentLines, "(none logged)"),
    lookedUp,
  ]
    .join("\n")
    .trim();
  return { snapshot, read };
}

/** Just the data of crmContext. */
export function crmSnapshot(turns: AskTurn[] = [], budgetChars?: number): string {
  return crmContext(turns, budgetChars).snapshot;
}

/** The standing instructions, with or without the CRM data (pass crmContext(turns).snapshot so the records the conversation names are in it). */
export function askSystemPrompt(useCrm: boolean, snapshot = useCrm ? crmSnapshot() : ""): string {
  const O = loadOwner();
  const today = new Date(`${todayLocal()}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  const base = `You are a helpful, plain-spoken assistant built into the personal CRM of ${O.practiceIntro}. It runs privately on ${O.possessive} own computer. Today is ${today}.

Answer whatever ${O.first} asks: questions about contacts, deals and to-dos, help drafting a note, or anything else at all. Be direct and brief: lead with the answer, then only the detail that helps. Use short Markdown lists where they make an answer easier to scan.`;
  if (!useCrm) {
    return `${base}

You have not been given any CRM data in this conversation. If a question needs it, say so, and suggest ticking “Use my CRM data”.`;
  }
  return `${base}

The CRM data below was pulled just now for this conversation. It holds a directory of every company and person in the CRM; the standing lists (deals, to-dos that are late or due soon, replies being waited on, people due a touch, the latest interactions); and, last, the records of every person and company whose name appears in this conversation, looked up across the whole CRM, with their deals, to-dos and logged interactions.

For anything about ${O.possessive} contacts, deals, to-dos or history, use only this data: never invent people, deals, dates or numbers. Records are matched on names, so one can be there by coincidence (a shared first name, an everyday word): leave those out of the answer. When someone or something asked about has no record below, say the CRM has nothing under that name, and name anyone in the directory whose name looks like the same one spelled differently. Long records are shortened and lists say when lines were left out: when an answer could be incomplete for that reason, say so and point to the person's or company's page. You can't change the CRM; if asked to, say what to change and on which page (Pipeline, Actions, Keep Warm, a person's profile).

${fenced("CRM DATA", snapshot)}`;
}

/**
 * The conversation sent to the model: the system prompt, then as many of the
 * latest turns as fit the context window (the oldest are dropped first). The
 * last turn must be the owner's question; null when even that doesn't fit.
 */
export function askMessages(turns: AskTurn[], system: string, numCtx = getAiSettings().numCtx): ChatTurn[] | null {
  const room = numCtx * 4 - system.length - ANSWER_RESERVE_CHARS;
  const kept: AskTurn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i];
    if (used + t.content.length > room) break;
    kept.unshift(t);
    used += t.content.length;
  }
  // A conversation can't start with an answer.
  while (kept.length && kept[0].role !== "user") kept.shift();
  if (!kept.length || kept[kept.length - 1].role !== "user") return null;
  return [{ role: "system", content: system }, ...kept];
}
