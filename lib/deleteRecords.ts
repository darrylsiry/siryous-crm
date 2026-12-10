import type Database from "better-sqlite3";
import { isIsoDate } from "./dates.mjs";

/**
 * Deleting a person or a company (the Delete button on a profile and on its
 * edit page). What goes and what stays:
 *
 * Person — deleted with them: their interactions, to-dos (open and done),
 * prep briefs, connections (both directions), outreach messages, earlier
 * versions of their profile text, and news stories about nobody else.
 * Kept: deals, unlinked from them (a deal is pipeline history, and a deal
 * with no contact is a normal one); a deal that also names a company stays
 * with that company. Their company's last touch is recomputed.
 *
 * Company — deleted with it: interactions and to-dos filed on the company
 * alone (no person), earlier versions of its profile text, and news stories
 * about nobody else. Kept: its people, with no company, and everything logged
 * with them (interactions and to-dos lose only the company link); deals,
 * unlinked from it (one with a contact stays with that person).
 *
 * Either way, references that aren't foreign keys are cleaned up too, so a
 * later record that reuses the slug or id doesn't inherit them: News Feed
 * refs and check stamps, Coach proposals' person, and the profile a Log draft
 * was opened from. Every delete and unlink is done explicitly rather than
 * left to the foreign keys, all in one transaction.
 */

export type RecordKind = "person" | "company";

export interface DeleteSummary {
  kind: RecordKind;
  id: number;
  slug: string;
  name: string;
  /** Deleted with the record. */
  removed: {
    interactions: number;
    openTodos: number;
    doneTodos: number;
    briefs: number;
    connections: number;
    outreach: number;
    history: number;
    news: number;
  };
  /** Kept, without their link to the record. */
  kept: {
    /** Each deal, and who it still belongs to once the record is gone (null: nobody). */
    deals: { id: number; name: string; stillWith: string | null }[];
    /** Company: its people (kept, with no company). */
    people: number;
    /** Company: interactions and to-dos logged with one of its people (they stay on that person). */
    personInteractions: number;
    personTodos: number;
    /** Person: Coach proposals that named them (kept, with no person). */
    proposals: number;
  };
}

/** news_items.about as a list of refs; null when it isn't a JSON array (left untouched). */
function parseAbout(json: string): string[] | null {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v.filter((r): r is string => typeof r === "string") : null;
  } catch {
    return null;
  }
}

/**
 * News stories that name `ref` ("p:<slug>" / "c:<slug>"): `only` names no
 * other existing person or company (deleted with the record), `shared` does
 * (the ref is just taken off). A ref to a record deleted earlier doesn't count.
 */
function newsWithRef(db: Database.Database, ref: string): { only: number[]; shared: { id: number; about: string[] }[] } {
  const rows = db.prepare(`SELECT id, about FROM news_items WHERE instr(about, ?) > 0`).all(JSON.stringify(ref)) as { id: number; about: string }[];
  const person = db.prepare(`SELECT 1 FROM people WHERE slug=?`);
  const company = db.prepare(`SELECT 1 FROM companies WHERE slug=?`);
  const exists = (r: string) => (r.startsWith("p:") ? !!person.get(r.slice(2)) : r.startsWith("c:") ? !!company.get(r.slice(2)) : false);
  const only: number[] = [];
  const shared: { id: number; about: string[] }[] = [];
  for (const row of rows) {
    const refs = parseAbout(row.about);
    if (!refs?.includes(ref)) continue;
    const rest = refs.filter((r) => r !== ref);
    if (rest.some(exists)) shared.push({ id: row.id, about: rest });
    else only.push(row.id);
  }
  return { only, shared };
}

const n = (db: Database.Database, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

/** What deleting this person or company would take and leave; null when there's no such record. Writes nothing. */
export function deleteSummary(db: Database.Database, kind: RecordKind, id: number): DeleteSummary | null {
  if (!Number.isInteger(id) || id <= 0) return null;
  if (kind === "person") {
    const p = db.prepare(`SELECT id, slug, name FROM people WHERE id=?`).get(id) as { id: number; slug: string; name: string } | undefined;
    if (!p) return null;
    const deals = db
      .prepare(`SELECT o.id, o.name, c.name AS other FROM opportunities o LEFT JOIN companies c ON c.id = o.company_id WHERE o.person_id=? ORDER BY o.name, o.id`)
      .all(id) as { id: number; name: string; other: string | null }[];
    return {
      kind,
      ...p,
      removed: {
        interactions: n(db, `SELECT COUNT(*) AS n FROM interactions WHERE person_id=?`, id),
        openTodos: n(db, `SELECT COUNT(*) AS n FROM action_items WHERE person_id=? AND status='open'`, id),
        doneTodos: n(db, `SELECT COUNT(*) AS n FROM action_items WHERE person_id=? AND status<>'open'`, id),
        briefs: n(db, `SELECT COUNT(*) AS n FROM briefs WHERE person_id=?`, id),
        connections: n(db, `SELECT COUNT(*) AS n FROM connections WHERE from_person_id=? OR to_person_id=?`, id, id),
        outreach: n(db, `SELECT COUNT(*) AS n FROM outreach WHERE person_id=?`, id),
        history: n(db, `SELECT COUNT(*) AS n FROM section_history WHERE entity='person' AND entity_id=?`, id),
        news: newsWithRef(db, `p:${p.slug}`).only.length,
      },
      kept: {
        deals: deals.map((d) => ({ id: d.id, name: d.name, stillWith: d.other })),
        people: 0,
        personInteractions: 0,
        personTodos: 0,
        proposals: n(db, `SELECT COUNT(*) AS n FROM coach_proposals WHERE person_slug=?`, p.slug),
      },
    };
  }
  const c = db.prepare(`SELECT id, slug, name FROM companies WHERE id=?`).get(id) as { id: number; slug: string; name: string } | undefined;
  if (!c) return null;
  const deals = db
    .prepare(`SELECT o.id, o.name, p.name AS other FROM opportunities o LEFT JOIN people p ON p.id = o.person_id WHERE o.company_id=? ORDER BY o.name, o.id`)
    .all(id) as { id: number; name: string; other: string | null }[];
  return {
    kind,
    ...c,
    removed: {
      interactions: n(db, `SELECT COUNT(*) AS n FROM interactions WHERE company_id=? AND person_id IS NULL`, id),
      openTodos: n(db, `SELECT COUNT(*) AS n FROM action_items WHERE company_id=? AND person_id IS NULL AND status='open'`, id),
      doneTodos: n(db, `SELECT COUNT(*) AS n FROM action_items WHERE company_id=? AND person_id IS NULL AND status<>'open'`, id),
      briefs: 0,
      connections: 0,
      outreach: 0,
      history: n(db, `SELECT COUNT(*) AS n FROM section_history WHERE entity='company' AND entity_id=?`, id),
      news: newsWithRef(db, `c:${c.slug}`).only.length,
    },
    kept: {
      deals: deals.map((d) => ({ id: d.id, name: d.name, stillWith: d.other })),
      people: n(db, `SELECT COUNT(*) AS n FROM people WHERE company_id=?`, id),
      personInteractions: n(db, `SELECT COUNT(*) AS n FROM interactions WHERE company_id=? AND person_id IS NOT NULL`, id),
      personTodos: n(db, `SELECT COUNT(*) AS n FROM action_items WHERE company_id=? AND person_id IS NOT NULL`, id),
      proposals: 0,
    },
  };
}

/** Take `ref` off every news story; a story about nobody else is deleted. */
function dropNewsRef(db: Database.Database, ref: string) {
  const { only, shared } = newsWithRef(db, ref);
  const del = db.prepare(`DELETE FROM news_items WHERE id=?`);
  const set = db.prepare(`UPDATE news_items SET about=? WHERE id=?`);
  for (const id of only) del.run(id);
  for (const s of shared) set.run(JSON.stringify(s.about), s.id);
}

/**
 * Delete a person or company and what goes with it (see the top of this
 * file), in one transaction. Returns what was removed and kept, counted
 * inside that transaction; null (and nothing changed) when there's no such record.
 */
export function deleteRecord(db: Database.Database, kind: RecordKind, id: number): DeleteSummary | null {
  let summary: DeleteSummary | null = null;
  // IMMEDIATE: take the write lock before counting, so another process
  // (the MCP server) can't change things between the counts and the delete.
  db.transaction(() => {
    summary = deleteSummary(db, kind, id);
    if (!summary) return;
    if (kind === "person") removePerson(db, summary);
    else removeCompany(db, summary);
  }).immediate();
  return summary;
}

function removePerson(db: Database.Database, { id, slug }: DeleteSummary) {
  // Their interactions go with them, so a company they were logged against may lose its last touch.
  const companies = db
    .prepare(`SELECT company_id, MAX(date) AS d FROM interactions WHERE person_id=? AND company_id IS NOT NULL GROUP BY company_id`)
    .all(id) as { company_id: number; d: string }[];
  db.prepare(`DELETE FROM interactions WHERE person_id=?`).run(id);
  db.prepare(`DELETE FROM action_items WHERE person_id=?`).run(id);
  db.prepare(`DELETE FROM briefs WHERE person_id=?`).run(id);
  db.prepare(`DELETE FROM connections WHERE from_person_id=? OR to_person_id=?`).run(id, id);
  db.prepare(`DELETE FROM outreach WHERE person_id=?`).run(id);
  db.prepare(`DELETE FROM section_history WHERE entity='person' AND entity_id=?`).run(id);
  db.prepare(`UPDATE opportunities SET person_id=NULL, updated_at=datetime('now') WHERE person_id=?`).run(id);
  db.prepare(`UPDATE coach_proposals SET person_slug=NULL WHERE person_slug=?`).run(slug);
  db.prepare(`UPDATE log_drafts SET hint_person_id=NULL WHERE hint_person_id=?`).run(id);
  db.prepare(`DELETE FROM news_checks WHERE kind='p' AND subject_id=?`).run(id);
  dropNewsRef(db, `p:${slug}`);
  db.prepare(`DELETE FROM people WHERE id=?`).run(id);
  for (const c of companies) recomputeLastTouch(db, "companies", "company_id", c.company_id, c.d);
}

function removeCompany(db: Database.Database, { id, slug }: DeleteSummary) {
  db.prepare(`DELETE FROM interactions WHERE company_id=? AND person_id IS NULL`).run(id);
  db.prepare(`UPDATE interactions SET company_id=NULL WHERE company_id=?`).run(id);
  db.prepare(`DELETE FROM action_items WHERE company_id=? AND person_id IS NULL`).run(id);
  db.prepare(`UPDATE action_items SET company_id=NULL WHERE company_id=?`).run(id);
  db.prepare(`UPDATE opportunities SET company_id=NULL, updated_at=datetime('now') WHERE company_id=?`).run(id);
  // updated_at moves so an edit form opened before the delete can't save the old company back.
  db.prepare(`UPDATE people SET company_id=NULL, updated_at=datetime('now') WHERE company_id=?`).run(id);
  db.prepare(`DELETE FROM section_history WHERE entity='company' AND entity_id=?`).run(id);
  db.prepare(`UPDATE log_drafts SET hint_company_id=NULL WHERE hint_company_id=?`).run(id);
  db.prepare(`DELETE FROM news_checks WHERE kind='c' AND subject_id=?`).run(id);
  dropNewsRef(db, `c:${slug}`);
  db.prepare(`DELETE FROM companies WHERE id=?`).run(id);
}

/**
 * After an interaction disappears, the contact's last_touch may point at a date
 * that no longer has an interaction behind it. Only recompute when the deleted
 * date could have been the one that set it (a last_touch newer than every
 * interaction was set by hand and is left alone). A person's imported
 * "connected on" date is a touch with no interaction behind it, so last_touch
 * never drops below it.
 */
export function recomputeLastTouch(
  db: Database.Database,
  table: "people" | "companies",
  fk: "person_id" | "company_id",
  id: number,
  deletedDate: string
) {
  const floorCol = table === "people" ? "connected_on" : "NULL";
  const row = db.prepare(`SELECT last_touch, ${floorCol} AS floor FROM ${table} WHERE id=?`).get(id) as
    | { last_touch: string | null; floor: string | null }
    | undefined;
  if (!row || !row.last_touch || deletedDate < row.last_touch) return;
  const newest = (
    db
      .prepare(`SELECT MAX(date) AS d FROM interactions WHERE ${fk} = ? AND date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'`)
      .get(id) as { d: string | null } | undefined
  )?.d;
  const dates = [newest, row.floor].filter((d): d is string => isIsoDate(d)).sort();
  const next = dates.at(-1) ?? null;
  if (next === row.last_touch) return;
  db.prepare(`UPDATE ${table} SET last_touch = ?, last_touch_note = NULL, updated_at = datetime('now') WHERE id = ?`).run(next, id);
}

// --- Words: the confirmation step and the toast after a delete ---

const count = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/** "a, b and c". */
export function andList(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** The confirmation step's "Deleted with it" lines (empty: nothing but the profile). */
export function removedLines(s: DeleteSummary): string[] {
  const r = s.removed;
  const alone = s.kind === "company";
  const lines = [
    r.interactions && count(r.interactions, alone ? "interaction logged on the company itself (not on a person)" : "logged interaction", alone ? "interactions logged on the company itself (not on a person)" : "logged interactions"),
    r.openTodos && count(r.openTodos, alone ? "open to-do filed on the company alone" : "open to-do", alone ? "open to-dos filed on the company alone" : "open to-dos"),
    r.doneTodos && count(r.doneTodos, alone ? "done to-do filed on the company alone" : "done to-do", alone ? "done to-dos filed on the company alone" : "done to-dos"),
    r.briefs && count(r.briefs, "prep brief", "prep briefs"),
    r.connections && count(r.connections, "connection to another person", "connections to other people"),
    r.outreach && count(r.outreach, "outreach message", "outreach messages"),
    r.history && count(r.history, "earlier version of profile text", "earlier versions of profile text"),
    r.news && count(r.news, `news story about ${alone ? "it" : "them"} alone`, `news stories about ${alone ? "it" : "them"} alone`),
  ];
  return lines.filter((l): l is string => !!l);
}

/** The confirmation step's "Kept" lines, deals apart (they're listed by name). */
export function keptLines(s: DeleteSummary): string[] {
  const k = s.kept;
  const lines: string[] = [];
  if (k.people) lines.push(`${count(k.people, "person who works there keeps their profile", "people who work there keep their profiles")}, with no company`);
  const logged = [k.personInteractions && count(k.personInteractions, "interaction", "interactions"), k.personTodos && count(k.personTodos, "to-do", "to-dos")].filter(
    (x): x is string => !!x
  );
  if (logged.length) lines.push(`${andList(logged)} logged with ${k.people === 1 ? "that person stay" : "those people stay"} on their profile${k.people === 1 ? "" : "s"}`);
  if (k.proposals) lines.push(`${count(k.proposals, "Coach suggestion that named them is", "Coach suggestions that named them are")} kept, without a person`);
  return lines;
}

/** The toast on the list page after a delete: "Deleted Sam Lee, 3 interactions and 2 to-dos · kept 1 deal". */
export function deletedMessage(s: DeleteSummary): string {
  const r = s.removed;
  const todos = r.openTodos + r.doneTodos;
  const gone = [
    r.interactions && count(r.interactions, "interaction", "interactions"),
    todos && count(todos, "to-do", "to-dos"),
    r.briefs && count(r.briefs, "brief", "briefs"),
    r.connections && count(r.connections, "connection", "connections"),
    r.outreach && count(r.outreach, "outreach message", "outreach messages"),
  ].filter((x): x is string => !!x);
  const kept = [
    s.kept.people && count(s.kept.people, "person", "people"),
    s.kept.deals.length && count(s.kept.deals.length, "deal", "deals"),
  ].filter((x): x is string => !!x);
  return `Deleted ${andList([s.name, ...gone])}${kept.length ? ` · kept ${andList(kept)}` : ""}`;
}
