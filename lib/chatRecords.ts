/**
 * What the Ask bar looks up for a conversation, across the whole CRM: the
 * people and companies it names (their records in full), other records whose
 * text mentions a word from the question, and a directory of every name.
 * Without these the model sees only the standing lists in lib/chat.ts (open
 * deals, near to-dos, recent contact), and anyone outside them looks absent.
 *
 * Read-only. Names are matched in code, not by the model, so the same
 * question always pulls the same records.
 */
import { KINDS, STAGES, STATUS } from "./db";
import { allCompanies, allOpportunities, allPeople, connectionsFor, interactionsFor, openActionItems, search } from "./queries";
import { COMPANY_SEARCH_COLUMNS, PEOPLE_SEARCH_COLUMNS } from "./rules.mjs";
import { withinBudget } from "./ai";
import type { AskTurn } from "./chat";
import type { ActionItemJoined, Interaction, OpportunityJoined } from "./types";

/** Text on one line with Markdown marks removed (a link keeps its words, not its address), cut to `max` characters. */
export const oneLine = (s: string | null | undefined, max = 160) => {
  const t = (s ?? "")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1")
    .replace(/[#*_>`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, Math.max(1, max - 1))}…` : t;
};

const facts = (parts: (string | null | false | undefined | 0)[]) => parts.filter(Boolean).join(" | ");

/** The CRM's records, read once per question. */
export interface World {
  people: ReturnType<typeof allPeople>;
  companies: ReturnType<typeof allCompanies>;
  deals: OpportunityJoined[];
  actions: ActionItemJoined[];
  today: string;
}
export function loadWorld(today: string): World {
  return { people: allPeople(), companies: allCompanies(), deals: allOpportunities(), actions: openActionItems(), today };
}
type PersonRow = World["people"][number];
type CompanyRow = World["companies"][number];

/* ───────────────────────── matching names ───────────────────────── */

/**
 * Words that never single out a record on their own: everyday English, the
 * words people use to ask about a CRM, and the generic words in company names.
 */
const COMMON = new Set(
  `a about after again all also am an and any are as at back be been before being both but by can could did do does doing done down
   each few for from get give go going got had has have having he her here hers him his how i if in into is it its just know last
   latest let like look make many may me might more most much my need new next no nor not now of off on once one only or other our out
   over own please same say see she should show so some such tell than that the their them then there these they thing things this
   those through to too under until up us very want was we were what when where which while who whom whose why will with would yet
   you your anything anyone anybody everything everyone nothing someone something several
   call calls called contact contacts deal deals draft email emails follow followup meeting meetings note notes people person
   status talk talked think today tomorrow touch update updates week weeks month months year years day days time first second third
   best good great open closed search per via yes ok okay hi hello thanks thank
   zero two three four five six seven eight nine ten
   co company companies corp corporation inc incorporated llc llp lp ltd limited plc group holdings partners capital management
   advisors advisory associates services solutions consulting international global ventures`
    .split(/\s+/)
    .filter(Boolean)
);
/** A word carried by this many names in the CRM (a shared first name, the owner's sector) no longer singles one out. */
const SHARED_BY = 4;

/** The words of a name or a question: lower case, accents and possessives dropped. */
export function words(text: string): string[] {
  return (
    text
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/['’]s\b/g, "")
      .replace(/['’]/g, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

interface Candidate {
  kind: "person" | "company";
  id: number;
  name: string;
  /** Every word of the name that counts (everyday and generic words left out, unless the name is made of nothing else). */
  all: string[];
  /** The words that can pull the record on their own; empty when only the whole name can. */
  telling: string[];
  /** A name made only of everyday words ("Next", "First Group"): matched only when written out exactly, capitals included. */
  exact: boolean;
}

function candidates(w: World): Candidate[] {
  const raw = [
    ...w.companies.map((c) => ({ kind: "company" as const, id: c.id, name: c.name })),
    ...w.people.map((p) => ({ kind: "person" as const, id: p.id, name: p.name })),
  ].map((r) => ({ ...r, ws: [...new Set(words(r.name))] }));
  const carriedBy = new Map<string, number>();
  for (const r of raw) for (const x of r.ws) carriedBy.set(x, (carriedBy.get(x) ?? 0) + 1);
  return raw.map(({ ws, ...r }) => {
    const kept = ws.filter((x) => x.length > 1 && !COMMON.has(x));
    return { ...r, all: kept.length ? kept : ws, telling: kept.filter((x) => (carriedBy.get(x) ?? 0) < SHARED_BY), exact: !kept.length };
  });
}

export interface Named {
  kind: "person" | "company";
  id: number;
  name: string;
  /** 0 when the latest question names it, 1 for the turn before, and so on. */
  turnsAgo: number;
  /** The share of the name's words that were said. */
  cover: number;
  /** The words that matched. */
  said: string[];
}

/** How far back in the conversation names are still looked up, and how many records are opened. */
const TURNS_BACK = 6;
const MAX_RECORDS = 8;

/**
 * The people and companies a conversation names, the latest question's first.
 * In a question, part of a name is enough (a surname, or a first name few
 * share), unless the same turn gives another record's whole name that already
 * accounts for it. In the model's own answers only whole names count: they
 * run long, and a stray word in one shouldn't open a record.
 */
export function namedRecords(turns: AskTurn[], w: World): Named[] {
  const cands = candidates(w);
  const best = new Map<string, Named>();
  turns
    .slice(-TURNS_BACK)
    .reverse()
    .forEach((turn, turnsAgo) => {
      const said = new Set(words(turn.content));
      const hits = cands.flatMap((c) => {
        if (c.exact) return turn.content.includes(c.name) ? [{ c, matched: c.all, whole: true }] : [];
        const matched = c.all.filter((x) => said.has(x));
        const whole = matched.length === c.all.length;
        if (!matched.length || !(whole || (turn.role === "user" && matched.some((x) => c.telling.includes(x))))) return [];
        return [{ c, matched, whole }];
      });
      const wholes = hits.filter((h) => h.whole && h.c.all.length > 1);
      for (const h of hits) {
        if (!h.whole && wholes.some((f) => f.c.kind === h.c.kind && h.matched.every((x) => f.c.all.includes(x)))) continue;
        const key = `${h.c.kind}:${h.c.id}`;
        if (best.has(key)) continue; // a later turn already named it
        best.set(key, { kind: h.c.kind, id: h.c.id, name: h.c.name, turnsAgo, cover: h.matched.length / h.c.all.length, said: h.matched });
      }
    });
  return [...best.values()].sort((a, b) => a.turnsAgo - b.turnsAgo || b.cover - a.cover || a.name.localeCompare(b.name));
}

/**
 * A name in the latest question that too many people share to tell which is
 * meant ("john"), so that no record was opened for it: who they are, for the
 * model to ask which one.
 */
export function sharedNameNotes(question: string, opened: Named[], w: World): string[] {
  const open = new Set(opened.filter((n) => n.kind === "person").map((n) => n.id));
  return [...new Set(words(question))]
    .filter((x) => x.length > 1 && !COMMON.has(x))
    .flatMap((word) => {
      const carriers = w.people.filter((p) => words(p.name).includes(word));
      if (carriers.length < 2 || carriers.some((p) => open.has(p.id))) return [];
      const who = carriers.map((p) => (p.company_name ? `${p.name} (${p.company_name})` : p.name)).join(", ");
      return [`${carriers.length} people have "${word}" in their name, too many to tell which is meant, so no record was opened: ${who}. Ask which one.`];
    });
}

/* ───────────────────────── writing records out ───────────────────────── */

/** What has been written out already, so nothing is listed twice. */
export interface Shown {
  people: Set<number>;
  companies: Set<number>;
  deals: Set<number>;
  actions: Set<number>;
  interactions: Set<number>;
}
export const nothingShown = (): Shown => ({ people: new Set(), companies: new Set(), deals: new Set(), actions: new Set(), interactions: new Set() });

const statusOf = (key: string, note: string | null) => `status: ${STATUS[key]?.label ?? key}${note ? ` (${oneLine(note, 80)})` : ""}`;
const touchOf = (date: string | null, note: string | null) =>
  date ? `last touch ${date}${note ? ` (${oneLine(note, 60)})` : ""}` : note ? `last touch: ${oneLine(note, 60)}` : "no touch logged";

const PROFILE: [label: string, column: "relationship_intel" | "business_context" | "engagement_strategy" | "notes" | "extra_sections"][] = [
  ["Relationship", "relationship_intel"],
  ["Business context", "business_context"],
  ["Engagement strategy", "engagement_strategy"],
  ["Notes", "notes"],
  ["More", "extra_sections"],
];

/** The written sections of a profile, each cut in proportion when they don't all fit. */
function profileLines(row: PersonRow | CompanyRow, budget: number): string[] {
  const have = PROFILE.map(([label, col]) => [label, oneLine(row[col], Infinity)] as const).filter(([, t]) => t);
  const total = have.reduce((n, [, t]) => n + t.length, 0);
  if (total <= budget) return have.map(([label, t]) => `${label}: ${t}`);
  if (budget < 80) return [];
  return have.map(([label, t]) => `${label}: ${oneLine(t, Math.max(80, Math.floor((budget * t.length) / total)))}`);
}
const profileSize = (row: PersonRow | CompanyRow) => PROFILE.reduce((n, [label, col]) => n + (row[col] ? oneLine(row[col], Infinity).length + label.length + 3 : 0), 0);

const dealLine = (o: OpportunityJoined, withWhom: boolean, brief = false) =>
  facts([
    oneLine(o.name, 90),
    STAGES[o.stage]?.label ?? o.stage,
    KINDS[o.kind]?.label ?? o.kind,
    withWhom && [o.person_name, o.company_name].filter(Boolean).join(", "),
    !brief && o.value_note && `value: ${oneLine(o.value_note, 60)}`,
    o.next_step && `next: ${oneLine(o.next_step, brief ? 70 : 120)}`,
    !brief && o.notes && `notes: ${oneLine(o.notes, 220)}`,
  ]);

/** A record's deals, open and closed: in full when they fit, otherwise each in brief so that none goes unnamed. */
function dealLines(deals: OpportunityJoined[], budget: number, withWhom: boolean): string[] {
  const full = deals.map((o) => dealLine(o, withWhom));
  if (full.reduce((n, l) => n + l.length + 1, 0) <= budget) return full;
  return withinBudget(deals, (o) => dealLine(o, withWhom, true), () => 0, budget, (n) => `(${n} more deals not listed)`);
}

const todoLine = (a: ActionItemJoined, today: string, withWhom: boolean) =>
  facts([
    oneLine(a.title, 120),
    a.bucket_raw === "awaiting" && "waiting on them",
    a.due_date ? (a.due_date < today ? `was due ${a.due_date} (late)` : `due ${a.due_date}`) : "no date",
    withWhom && a.person_name,
  ]);

const INTERACTION_MAX = 700;
type LoggedInteraction = Interaction & { person_name?: string | null };

/** Logged interactions, newest first, each summary given an even share of the room; those already written out are only counted. */
function interactionLines(list: LoggedInteraction[], budget: number, shown: Shown, withWho: boolean): string[] {
  const fresh = list.filter((i) => !shown.interactions.has(i.id));
  const repeats = list.length - fresh.length;
  const already = repeats ? [`(${repeats} more already listed above)`] : [];
  if (!fresh.length) return already;
  const each = Math.max(140, Math.min(INTERACTION_MAX, Math.floor(budget / Math.min(fresh.length, 8)) - 40));
  const lines: string[] = [];
  let used = 0;
  for (const i of fresh) {
    const line = facts([i.date, withWho && i.person_name, i.channel && oneLine(i.channel, 50), oneLine(i.summary, each)]);
    if (used + line.length + 1 > budget && lines.length) break;
    lines.push(line);
    used += line.length + 1;
    shown.interactions.add(i.id);
  }
  const older = fresh.length - lines.length;
  return [...lines, ...(older ? [`(${older} older interactions not listed)`] : []), ...already];
}
const interactionsSize = (list: LoggedInteraction[], shown: Shown) =>
  list.reduce((n, i) => n + (shown.interactions.has(i.id) ? 0 : Math.min(i.summary.length, INTERACTION_MAX) + 40), 0);

/** A titled list inside a record, or nothing when it is empty. */
const titled = (title: string, lines: string[]) => (lines.length ? [title, ...lines.map((l) => `  ${l}`)] : []);

/**
 * The written profile and the logged interactions share what room is left:
 * everything when it fits, otherwise the profile keeps just under half.
 */
function splitRoom(room: number, profileWants: number, interactionsWant: number) {
  if (profileWants + interactionsWant <= room) return { forProfile: profileWants, forInteractions: Math.max(0, room - profileWants) };
  const forProfile = Math.min(profileWants, Math.max(Math.floor(room * 0.45), room - interactionsWant));
  return { forProfile, forInteractions: Math.max(0, room - forProfile) };
}

function personRecord(p: PersonRow, w: World, room: number, shown: Shown): string {
  shown.people.add(p.id);
  const head = [
    `PERSON: ${p.name}${p.role_title ? `, ${oneLine(p.role_title, 80)}` : ""}${p.company_name ? ` at ${p.company_name}` : ""}`,
    facts([
      statusOf(p.status_key, p.status_note),
      p.relationship_strength && `relationship: ${oneLine(p.relationship_strength, 30)}`,
      p.company_note && oneLine(p.company_note, 80),
      p.location && oneLine(p.location, 40),
      p.email,
      p.phone,
      p.tags && `tags: ${oneLine(p.tags, 80)}`,
      touchOf(p.last_touch, p.last_touch_note),
      p.cadence_days && `keep warm every ${p.cadence_days}d`,
      p.next_action && `next: ${oneLine(p.next_action, 160)}`,
    ]),
  ];
  const deals = w.deals.filter((o) => o.person_id === p.id);
  deals.forEach((o) => shown.deals.add(o.id));
  const todos = w.actions.filter((a) => a.person_id === p.id);
  todos.forEach((a) => shown.actions.add(a.id));
  const knows = connectionsFor(p.id);
  const lists = [
    ...titled("Deals, open and closed:", dealLines(deals, room * 0.2, false)),
    ...titled("Open to-dos:", withinBudget(todos, (a) => todoLine(a, w.today, false), () => 0, room * 0.12, (n) => `(${n} more to-dos not listed)`)),
    ...(knows.length ? [`Connected to: ${oneLine(knows.map((k) => (k.label ? `${k.name} (${k.label})` : k.name)).join(", "), 300)}`] : []),
  ];
  const logged = interactionsFor({ personId: p.id });
  const left = room - [...head, ...lists].join("\n").length;
  const { forProfile, forInteractions } = splitRoom(left, profileSize(p), interactionsSize(logged, shown));
  return [
    ...head,
    ...profileLines(p, forProfile),
    ...lists,
    ...titled("Logged interactions, newest first (date | how | what was said):", interactionLines(logged, forInteractions, shown, false)),
    ...(logged.length ? [] : ["No interactions logged."]),
  ].join("\n");
}

function companyRecord(c: CompanyRow, w: World, room: number, shown: Shown): string {
  shown.companies.add(c.id);
  const head = [
    `COMPANY: ${c.name}`,
    facts([
      statusOf(c.status_key, c.status_note),
      c.industry && oneLine(c.industry, 80),
      c.size && oneLine(c.size, 40),
      c.hq && oneLine(c.hq, 40),
      c.revenue_stage && oneLine(c.revenue_stage, 40),
      c.website,
      touchOf(c.last_touch, c.last_touch_note),
      c.next_action && `next: ${oneLine(c.next_action, 160)}`,
    ]),
  ];
  const staff = w.people.filter((p) => p.company_id === c.id);
  const staffIds = new Set(staff.map((p) => p.id));
  staff.forEach((p) => shown.people.add(p.id));
  const deals = w.deals.filter((o) => o.company_id === c.id || (o.person_id != null && staffIds.has(o.person_id)));
  deals.forEach((o) => shown.deals.add(o.id));
  const todos = w.actions.filter((a) => a.company_id === c.id || (a.person_id != null && staffIds.has(a.person_id)));
  todos.forEach((a) => shown.actions.add(a.id));
  const lists = [
    ...titled(
      "People there in the CRM:",
      staff.length
        ? withinBudget(
            staff,
            (p) =>
              facts([
                `${p.name}${p.role_title ? `, ${oneLine(p.role_title, 70)}` : ""}`,
                statusOf(p.status_key, null),
                p.relationship_strength && `relationship: ${oneLine(p.relationship_strength, 30)}`,
                touchOf(p.last_touch, null),
                p.next_action && `next: ${oneLine(p.next_action, 100)}`,
              ]),
            () => 0,
            room * 0.25,
            (n) => `(${n} more people not listed)`
          )
        : ["(nobody)"]
    ),
    ...titled("Deals, open and closed:", dealLines(deals, room * 0.25, true)),
    ...titled("Open to-dos:", withinBudget(todos, (a) => todoLine(a, w.today, true), () => 0, room * 0.1, (n) => `(${n} more to-dos not listed)`)),
  ];
  const logged = interactionsFor({ companyId: c.id }) as LoggedInteraction[];
  const left = room - [...head, ...lists].join("\n").length;
  const { forProfile, forInteractions } = splitRoom(left, profileSize(c), interactionsSize(logged, shown));
  return [
    ...head,
    ...profileLines(c, forProfile),
    ...lists,
    ...titled("Logged interactions with the company and its people, newest first (date | who | how | what was said):", interactionLines(logged, forInteractions, shown, true)),
    ...(logged.length ? [] : ["No interactions logged."]),
  ].join("\n");
}

/** The latest question's records get this many times the room of one named earlier in the conversation. */
const LATEST_WEIGHT = 5;
/** Fewer records are opened when there isn't about this much room for each. */
const MIN_RECORD_CHARS = 900;

/**
 * The records the conversation names, written out within `budget` characters.
 * A short record takes only the room it needs; what is left goes to the long
 * ones, with those the latest question names getting most of it.
 */
export function writeNamed(named: Named[], w: World, budget: number, shown: Shown): { blocks: string[]; read: string[]; opened: Named[] } {
  const open = named.slice(0, Math.max(1, Math.min(MAX_RECORDS, Math.floor(budget / MIN_RECORD_CHARS))));
  const weight = (n: Named) => (n.turnsAgo === 0 ? LATEST_WEIGHT : 1);
  const write = (n: Named, room: number, sh: Shown): string | null => {
    if (n.kind === "person") {
      const p = w.people.find((x) => x.id === n.id);
      return p ? personRecord(p, w, room, sh) : null;
    }
    const c = w.companies.find((x) => x.id === n.id);
    return c ? companyRecord(c, w, room, sh) : null;
  };
  const wants = open.map((n) => write(n, Infinity, nothingShown())?.length ?? 0);
  const room: number[] = [];
  let left = budget;
  let weightLeft = open.reduce((sum, n) => sum + weight(n), 0);
  for (const i of open.map((_, i) => i).sort((a, b) => wants[a] / weight(open[a]) - wants[b] / weight(open[b]))) {
    room[i] = Math.min(wants[i], Math.floor((left * weight(open[i])) / weightLeft));
    left -= room[i];
    weightLeft -= weight(open[i]);
  }
  const blocks: string[] = [];
  const read: string[] = [];
  const opened: Named[] = [];
  open.forEach((n, i) => {
    const block = write(n, room[i] >= wants[i] ? Infinity : room[i], shown);
    if (block == null) return;
    blocks.push(block);
    read.push(n.name);
    opened.push(n);
  });
  return { blocks, read, opened };
}

/* ───────────────────────── mentions elsewhere ───────────────────────── */

/** A word that isn't a name is looked for in the CRM's text only when this few records carry it: more, and it is an everyday word. */
const RARE_HITS = 6;
const MENTION_WORDS = 6;

const startsAWord = (word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu");

/** The text around the first place `re` matches, or null. */
function around(text: string | null | undefined, re: RegExp, span = 110): string | null {
  const flat = oneLine(text, Infinity);
  const at = flat.search(re);
  if (at < 0) return null;
  const from = Math.max(0, at - span);
  const to = Math.min(flat.length, at + span);
  return `${from > 0 ? "…" : ""}${flat.slice(from, to)}${to < flat.length ? "…" : ""}`;
}

/** The first of `columns` whose text mentions the word, as "column: …the text around it…". */
function firstMention(row: object, columns: string[], re: RegExp): string | null {
  for (const col of columns) {
    if (col === "name") continue;
    const hit = around((row as Record<string, unknown>)[col] as string | null, re);
    if (hit) return `${col.replace(/_/g, " ")}: ${hit}`;
  }
  return null;
}

/**
 * Other records whose text mentions a word of the latest question: deals,
 * interactions, to-dos, and other people's and companies' profiles. The words
 * tried are those that matched a name, and any others few records carry.
 */
export function mentionLines(question: string, named: Named[], w: World, budget: number, shown: Shown): string[] {
  const nameWords = new Set(named.filter((n) => n.turnsAgo === 0).flatMap((n) => n.said));
  const tried = [...new Set(words(question))]
    .filter((x) => x.length > 2 && !COMMON.has(x))
    .sort((a, b) => Number(nameWords.has(b)) - Number(nameWords.has(a)))
    .slice(0, MENTION_WORDS);
  const out: string[] = [];
  const listed = new Set<string>();
  for (const word of tried) {
    const re = startsAWord(word);
    const found = search(word);
    const lines: [key: string, line: string][] = [];
    let carriers = 0;
    for (const o of found.opportunities) {
      const where = around(o.name, re) ? "" : firstMention(o, ["notes", "next_step", "value_note"], re);
      if (where == null) continue;
      carriers++;
      if (!shown.deals.has(o.id)) lines.push([`d${o.id}`, `DEAL ${dealLine({ ...o, notes: null }, true)}${where ? ` | ${where}` : ""}`]);
    }
    for (const i of found.interactions) {
      const hit = around(i.summary, re, 160);
      if (!hit) continue;
      carriers++;
      if (!shown.interactions.has(i.id))
        lines.push([`i${i.id}`, `INTERACTION ${facts([i.date, [i.person_name, i.company_name].filter(Boolean).join(", "), i.channel && oneLine(i.channel, 50), hit])}`]);
    }
    for (const a of found.actions) {
      const hit = around(a.title, re) ? "" : firstMention(a, ["detail"], re);
      if (hit == null) continue;
      carriers++;
      if (!shown.actions.has(a.id))
        lines.push([`a${a.id}`, `TO-DO (${a.status}) ${facts([oneLine(a.title, 120), [a.person_name, a.company_name].filter(Boolean).join(", "), hit])}`]);
    }
    for (const p of found.people) {
      const hit = firstMention(p, PEOPLE_SEARCH_COLUMNS, re);
      if (!hit) continue;
      carriers++;
      if (!shown.people.has(p.id)) lines.push([`p${p.id}`, `PERSON ${p.name}${p.company_name ? ` (${p.company_name})` : ""} | ${hit}`]);
    }
    for (const c of found.companies) {
      const hit = firstMention(c, COMPANY_SEARCH_COLUMNS, re);
      if (!hit) continue;
      carriers++;
      if (!shown.companies.has(c.id)) lines.push([`c${c.id}`, `COMPANY ${c.name} | ${hit}`]);
    }
    if (!nameWords.has(word) && carriers > RARE_HITS) continue;
    for (const [key, line] of lines) {
      if (listed.has(key)) continue;
      listed.add(key);
      out.push(line);
    }
  }
  return withinBudget(out, (l) => l, () => 0, budget, (n) => `(${n} more mentions not listed)`);
}

/* ───────────────────────── the directory ───────────────────────── */

/** Every company with its status and the people at it, then the people with no company. */
export function directoryLines(w: World, budget: number): string[] {
  const at = new Map<number, string[]>();
  const loose: string[] = [];
  for (const p of [...w.people].sort((a, b) => a.name.localeCompare(b.name))) {
    if (p.company_id == null) loose.push(p.name);
    else at.set(p.company_id, [...(at.get(p.company_id) ?? []), p.name]);
  }
  const rows = [
    ...w.companies.map((c) => `${c.name} (${STATUS[c.status_key]?.label ?? c.status_key}): ${at.get(c.id)?.join(", ") ?? "nobody listed"}`),
    ...(loose.length ? [`No company: ${loose.join(", ")}`] : []),
  ];
  return withinBudget(rows, (l) => l, () => 0, budget, (n) => `(${n} more companies not listed)`);
}
