import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import Database from "better-sqlite3";
// Must come first: points CRM_DB_PATH at a temp file before anything loads lib/db.
import { tmp } from "./helpers/tempdb";
import { openDatabase } from "../lib/schema.mjs";
import { deleteRecord, deleteSummary, deletedMessage, keptLines, removedLines } from "../lib/deleteRecords";
import { putFlash, readFlash } from "../lib/flash";

after(() => tmp.cleanup());

/** A fresh database per test, so fixtures never leak between cases. */
let fileNo = 0;
function freshDb(): Database.Database {
  return openDatabase(Database, path.join(tmp.dir, `delete-${++fileNo}.db`)) as Database.Database;
}

const OLD = "2026-01-01 00:00:00";

/**
 * Two companies and four people with something of every kind linked to them:
 * Sam Lee and Riley Chen at Acme, Pat Quinn on their own, Taylor Kim at Blue Harbor.
 */
function seed(db: Database.Database) {
  const ins = (sql: string, ...args: unknown[]) => Number(db.prepare(sql).run(...args).lastInsertRowid);
  const acme = ins(`INSERT INTO companies (slug, name, last_touch) VALUES ('acme', 'Acme', '2026-06-01')`);
  const harbor = ins(`INSERT INTO companies (slug, name) VALUES ('blue-harbor', 'Blue Harbor')`);
  const person = db.prepare(`INSERT INTO people (slug, name, company_id, updated_at) VALUES (?, ?, ?, '${OLD}')`);
  const sam = Number(person.run("sam-lee", "Sam Lee", acme).lastInsertRowid);
  const riley = Number(person.run("riley-chen", "Riley Chen", acme).lastInsertRowid);
  const pat = Number(person.run("pat-quinn", "Pat Quinn", null).lastInsertRowid);
  const taylor = Number(person.run("taylor-kim", "Taylor Kim", harbor).lastInsertRowid);

  const interaction = db.prepare(`INSERT INTO interactions (person_id, company_id, date, summary) VALUES (?, ?, ?, ?)`);
  interaction.run(sam, acme, "2026-06-01", "sam at acme (newest)");
  interaction.run(sam, null, "2026-05-01", "sam alone");
  interaction.run(riley, acme, "2026-04-01", "riley at acme");
  interaction.run(null, acme, "2026-03-01", "acme alone");
  interaction.run(pat, null, "2026-02-01", "pat");

  const todo = db.prepare(`INSERT INTO action_items (title, person_id, company_id, status) VALUES (?, ?, ?, ?)`);
  todo.run("sam open", sam, null, "open");
  todo.run("sam done", sam, null, "done");
  todo.run("sam at acme", sam, acme, "open");
  todo.run("acme open", null, acme, "open");
  todo.run("acme done", null, acme, "done");
  todo.run("riley at acme", riley, acme, "open");
  todo.run("pat", pat, null, "open");

  db.prepare(`INSERT INTO briefs (person_id, title) VALUES (?, 'sam brief'), (?, 'pat brief')`).run(sam, pat);
  const conn = db.prepare(`INSERT INTO connections (from_person_id, to_person_id, label) VALUES (?, ?, ?)`);
  conn.run(sam, riley, "colleague");
  conn.run(pat, sam, "friend");
  conn.run(riley, pat, "neighbour");
  db.prepare(`INSERT INTO outreach (person_id, title) VALUES (?, 'to sam'), (?, 'to pat')`).run(sam, pat);

  const deal = db.prepare(`INSERT INTO opportunities (name, person_id, company_id, updated_at) VALUES (?, ?, ?, '${OLD}')`);
  deal.run("Advisory", sam, acme);
  deal.run("Board seat", sam, null);
  deal.run("Pilot", riley, acme);
  deal.run("Platform deal", null, acme);
  deal.run("Side project", pat, null);

  const hist = db.prepare(`INSERT INTO section_history (entity, entity_id, section, value) VALUES (?, ?, 'notes', 'old')`);
  hist.run("person", sam);
  hist.run("company", acme);
  hist.run("person", pat);

  const news = db.prepare(`INSERT INTO news_items (url, url_key, headline, headline_key, about) VALUES (?, ?, 'h', 'h', ?)`);
  const story = (key: string, about: string[]) => Number(news.run(`https://news.example/${key}`, key, JSON.stringify(about)).lastInsertRowid);
  const stories = {
    samOnly: story("sam-only", ["p:sam-lee"]),
    samAndAcme: story("sam-acme", ["p:sam-lee", "c:acme"]),
    samAndGone: story("sam-gone", ["p:sam-lee", "p:deleted-long-ago"]),
    acmeOnly: story("acme-only", ["c:acme"]),
    acmeAndRiley: story("acme-riley", ["c:acme", "p:riley-chen"]),
    lookalike: story("lookalike", ["p:sam-lee-2", "c:acme-2"]),
  };
  const check = db.prepare(`INSERT INTO news_checks (kind, subject_id, checked_at) VALUES (?, ?, '2026-11-01')`);
  check.run("p", sam);
  check.run("c", acme);
  check.run("p", pat);

  const session = ins(`INSERT INTO coach_sessions (week_start) VALUES ('2026-11-30')`);
  const prop = db.prepare(`INSERT INTO coach_proposals (session_id, kind, title, person_slug) VALUES (?, 'create', ?, ?)`);
  const samProposal = Number(prop.run(session, "call sam", "sam-lee").lastInsertRowid);
  const patProposal = Number(prop.run(session, "call pat", "pat-quinn").lastInsertRowid);

  const draft = db.prepare(`INSERT INTO log_drafts (raw_text, hint_person_id, hint_company_id) VALUES ('notes', ?, ?)`);
  const samDraft = Number(draft.run(sam, null).lastInsertRowid);
  const acmeDraft = Number(draft.run(null, acme).lastInsertRowid);
  const patDraft = Number(draft.run(pat, null).lastInsertRowid);

  return { acme, harbor, sam, riley, pat, taylor, stories, samProposal, patProposal, samDraft, acmeDraft, patDraft };
}

const all = <T>(db: Database.Database, sql: string, ...args: unknown[]) => db.prepare(sql).all(...args) as T[];
const one = <T>(db: Database.Database, sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T;
const col = (db: Database.Database, sql: string, ...args: unknown[]) => all<Record<string, unknown>>(db, sql, ...args).map((r) => Object.values(r)[0]);
const about = (db: Database.Database, id: number) => {
  const row = one<{ about: string } | undefined>(db, `SELECT about FROM news_items WHERE id=?`, id);
  return row ? JSON.parse(row.about) : undefined;
};

/** Every reference to a person or company that no longer points anywhere. Empty when the database is clean. */
function orphans(db: Database.Database): string[] {
  const problems: string[] = [];
  for (const fk of db.pragma("foreign_key_check") as { table: string; rowid: number; parent: string }[]) {
    problems.push(`${fk.table} row ${fk.rowid} → missing ${fk.parent}`);
  }
  const checks: [string, string][] = [
    ["interactions on nobody", `SELECT id FROM interactions WHERE person_id IS NULL AND company_id IS NULL`],
    ["interactions on a missing person", `SELECT id FROM interactions WHERE person_id NOT IN (SELECT id FROM people)`],
    ["connections to a missing person", `SELECT id FROM connections WHERE from_person_id NOT IN (SELECT id FROM people) OR to_person_id NOT IN (SELECT id FROM people)`],
    ["briefs on nobody", `SELECT id FROM briefs WHERE person_id IS NULL OR person_id NOT IN (SELECT id FROM people)`],
    ["outreach to nobody", `SELECT id FROM outreach WHERE person_id IS NULL OR person_id NOT IN (SELECT id FROM people)`],
    ["to-dos on a missing record", `SELECT id FROM action_items WHERE person_id NOT IN (SELECT id FROM people) OR company_id NOT IN (SELECT id FROM companies)`],
    ["deals on a missing record", `SELECT id FROM opportunities WHERE person_id NOT IN (SELECT id FROM people) OR company_id NOT IN (SELECT id FROM companies)`],
    ["people at a missing company", `SELECT id FROM people WHERE company_id NOT IN (SELECT id FROM companies)`],
    [
      "section history of a missing record",
      `SELECT id FROM section_history WHERE (entity='person' AND entity_id NOT IN (SELECT id FROM people)) OR (entity='company' AND entity_id NOT IN (SELECT id FROM companies))`,
    ],
    [
      "news checks of a missing record",
      `SELECT subject_id FROM news_checks WHERE (kind='p' AND subject_id NOT IN (SELECT id FROM people)) OR (kind='c' AND subject_id NOT IN (SELECT id FROM companies))`,
    ],
    [
      "log drafts opened from a missing profile",
      `SELECT id FROM log_drafts WHERE hint_person_id NOT IN (SELECT id FROM people) OR hint_company_id NOT IN (SELECT id FROM companies)`,
    ],
    ["coach proposals naming a missing person", `SELECT id FROM coach_proposals WHERE person_slug NOT IN (SELECT slug FROM people)`],
  ];
  for (const [what, sql] of checks) {
    const ids = col(db, sql);
    if (ids.length) problems.push(`${what}: ${ids.join(", ")}`);
  }
  // News refs: the fixture's ref to a record deleted long ago is the only one allowed to dangle.
  const slugs = new Set([
    ...col(db, `SELECT 'p:' || slug FROM people`),
    ...col(db, `SELECT 'c:' || slug FROM companies`),
    "p:deleted-long-ago",
    "p:sam-lee-2",
    "c:acme-2",
  ]);
  for (const r of all<{ id: number; about: string }>(db, `SELECT id, about FROM news_items`)) {
    const refs = JSON.parse(r.about) as string[];
    const bad = refs.filter((x) => !slugs.has(x));
    if (bad.length) problems.push(`news story ${r.id} about ${bad.join(", ")}`);
    if (!refs.length) problems.push(`news story ${r.id} about nobody`);
  }
  return problems;
}

describe("deleting a person", () => {
  test("the confirmation counts what goes and what stays, and writes nothing", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const before = col(db, `SELECT COUNT(*) FROM interactions`);
      const s = deleteSummary(db, "person", f.sam)!;
      assert.equal(s.name, "Sam Lee");
      assert.deepEqual(s.removed, {
        interactions: 2,
        openTodos: 2,
        doneTodos: 1,
        briefs: 1,
        connections: 2,
        outreach: 1,
        history: 1,
        news: 2, // only about Sam, or about Sam and a record that no longer exists
      });
      assert.deepEqual(s.kept, {
        deals: [
          { id: 1, name: "Advisory", stillWith: "Acme" },
          { id: 2, name: "Board seat", stillWith: null },
        ],
        people: 0,
        personInteractions: 0,
        personTodos: 0,
        proposals: 1,
      });
      assert.deepEqual(col(db, `SELECT COUNT(*) FROM interactions`), before);
      assert.equal(one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM people WHERE id=?`, f.sam).n, 1);
    } finally {
      db.close();
    }
  });

  test("removes their interactions, to-dos, briefs, connections, outreach and profile history; keeps their deals unlinked", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const s = deleteRecord(db, "person", f.sam);
      assert.equal(s?.name, "Sam Lee");

      assert.equal(one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM people WHERE id=?`, f.sam).n, 0);
      assert.deepEqual(col(db, `SELECT summary FROM interactions ORDER BY id`), ["riley at acme", "acme alone", "pat"]);
      assert.deepEqual(col(db, `SELECT title FROM action_items ORDER BY id`), ["acme open", "acme done", "riley at acme", "pat"]);
      assert.deepEqual(col(db, `SELECT title FROM briefs`), ["pat brief"]);
      assert.deepEqual(all(db, `SELECT from_person_id AS f, to_person_id AS t FROM connections`), [{ f: f.riley, t: f.pat }]);
      assert.deepEqual(col(db, `SELECT title FROM outreach`), ["to pat"]);
      assert.deepEqual(all(db, `SELECT entity, entity_id FROM section_history ORDER BY id`), [
        { entity: "company", entity_id: f.acme },
        { entity: "person", entity_id: f.pat },
      ]);

      // Deals stay; one that also named a company stays with it.
      const deals = all<{ name: string; person_id: number | null; company_id: number | null; updated_at: string }>(
        db,
        `SELECT name, person_id, company_id, updated_at FROM opportunities ORDER BY id`
      );
      assert.deepEqual(
        deals.map(({ name, person_id, company_id }) => ({ name, person_id, company_id })),
        [
          { name: "Advisory", person_id: null, company_id: f.acme },
          { name: "Board seat", person_id: null, company_id: null },
          { name: "Pilot", person_id: f.riley, company_id: f.acme },
          { name: "Platform deal", person_id: null, company_id: f.acme },
          { name: "Side project", person_id: f.pat, company_id: null },
        ]
      );
      assert.notEqual(deals[0].updated_at, OLD, "an open deal form must notice the change");
      assert.equal(deals[2].updated_at, OLD, "other deals are untouched");

      // Their company's last touch falls back to the newest interaction it still has.
      assert.equal(one<{ last_touch: string }>(db, `SELECT last_touch FROM companies WHERE id=?`, f.acme).last_touch, "2026-04-01");
      assert.deepEqual(orphans(db), []);
    } finally {
      db.close();
    }
  });

  test("cleans up what refers to them by slug or id: news, news checks, Coach proposals, Log drafts", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      deleteRecord(db, "person", f.sam);

      assert.equal(about(db, f.stories.samOnly), undefined, "a story only about them goes");
      assert.equal(about(db, f.stories.samAndGone), undefined, "so does one whose other subject no longer exists");
      assert.deepEqual(about(db, f.stories.samAndAcme), ["c:acme"], "a shared story stays, without them");
      assert.deepEqual(about(db, f.stories.acmeOnly), ["c:acme"]);
      assert.deepEqual(about(db, f.stories.lookalike), ["p:sam-lee-2", "c:acme-2"], "a slug that merely starts the same is left alone");

      assert.deepEqual(all(db, `SELECT kind, subject_id FROM news_checks ORDER BY kind, subject_id`), [
        { kind: "c", subject_id: f.acme },
        { kind: "p", subject_id: f.pat },
      ]);
      assert.equal(one<{ s: string | null }>(db, `SELECT person_slug AS s FROM coach_proposals WHERE id=?`, f.samProposal).s, null);
      assert.equal(one<{ s: string | null }>(db, `SELECT person_slug AS s FROM coach_proposals WHERE id=?`, f.patProposal).s, "pat-quinn");
      assert.equal(one<{ h: number | null }>(db, `SELECT hint_person_id AS h FROM log_drafts WHERE id=?`, f.samDraft).h, null);
      assert.equal(one<{ h: number | null }>(db, `SELECT hint_person_id AS h FROM log_drafts WHERE id=?`, f.patDraft).h, f.pat);

      // A new contact who gets the freed slug (and here even the freed id) inherits none of it.
      const again = Number(db.prepare(`INSERT INTO people (id, slug, name) VALUES (?, 'sam-lee', 'Sam Lee')`).run(f.sam).lastInsertRowid);
      assert.equal(again, f.sam);
      assert.equal(col(db, `SELECT id FROM news_items WHERE instr(about, '"p:sam-lee"') > 0`).length, 0);
      assert.equal(col(db, `SELECT subject_id FROM news_checks WHERE kind='p' AND subject_id=?`, again).length, 0);
      assert.equal(col(db, `SELECT id FROM coach_proposals WHERE person_slug='sam-lee'`).length, 0);
      assert.equal(col(db, `SELECT id FROM log_drafts WHERE hint_person_id=?`, again).length, 0);
    } finally {
      db.close();
    }
  });
});

describe("deleting a company", () => {
  test("the confirmation counts what goes and what stays", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const s = deleteSummary(db, "company", f.acme)!;
      assert.deepEqual(s.removed, { interactions: 1, openTodos: 1, doneTodos: 1, briefs: 0, connections: 0, outreach: 0, history: 1, news: 1 });
      assert.deepEqual(s.kept, {
        deals: [
          { id: 1, name: "Advisory", stillWith: "Sam Lee" },
          { id: 3, name: "Pilot", stillWith: "Riley Chen" },
          { id: 4, name: "Platform deal", stillWith: null },
        ],
        people: 2,
        personInteractions: 2,
        personTodos: 2,
        proposals: 0,
      });
    } finally {
      db.close();
    }
  });

  test("its people stay with no company, with everything logged on them; what was filed on the company alone goes", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const s = deleteRecord(db, "company", f.acme);
      assert.equal(s?.name, "Acme");

      assert.deepEqual(col(db, `SELECT slug FROM companies`), ["blue-harbor"]);
      const people = all<{ slug: string; company_id: number | null; updated_at: string }>(db, `SELECT slug, company_id, updated_at FROM people ORDER BY id`);
      assert.deepEqual(
        people.map(({ slug, company_id }) => ({ slug, company_id })),
        [
          { slug: "sam-lee", company_id: null },
          { slug: "riley-chen", company_id: null },
          { slug: "pat-quinn", company_id: null },
          { slug: "taylor-kim", company_id: f.harbor },
        ]
      );
      assert.notEqual(people[0].updated_at, OLD, "an edit form opened earlier can't save the old company back");
      assert.equal(people[2].updated_at, OLD, "people who weren't there are untouched");

      assert.deepEqual(all(db, `SELECT summary, person_id, company_id FROM interactions ORDER BY id`), [
        { summary: "sam at acme (newest)", person_id: f.sam, company_id: null },
        { summary: "sam alone", person_id: f.sam, company_id: null },
        { summary: "riley at acme", person_id: f.riley, company_id: null },
        { summary: "pat", person_id: f.pat, company_id: null },
      ]);
      assert.deepEqual(all(db, `SELECT title, person_id, company_id FROM action_items ORDER BY id`), [
        { title: "sam open", person_id: f.sam, company_id: null },
        { title: "sam done", person_id: f.sam, company_id: null },
        { title: "sam at acme", person_id: f.sam, company_id: null },
        { title: "riley at acme", person_id: f.riley, company_id: null },
        { title: "pat", person_id: f.pat, company_id: null },
      ]);
      assert.deepEqual(all(db, `SELECT name, person_id, company_id FROM opportunities ORDER BY id`), [
        { name: "Advisory", person_id: f.sam, company_id: null },
        { name: "Board seat", person_id: f.sam, company_id: null },
        { name: "Pilot", person_id: f.riley, company_id: null },
        { name: "Platform deal", person_id: null, company_id: null },
        { name: "Side project", person_id: f.pat, company_id: null },
      ]);
      // Nothing a person owns goes with their company.
      assert.equal(col(db, `SELECT id FROM briefs`).length, 2);
      assert.equal(col(db, `SELECT id FROM connections`).length, 3);
      assert.equal(col(db, `SELECT id FROM outreach`).length, 2);

      assert.deepEqual(all(db, `SELECT entity, entity_id FROM section_history ORDER BY id`), [
        { entity: "person", entity_id: f.sam },
        { entity: "person", entity_id: f.pat },
      ]);
      assert.equal(about(db, f.stories.acmeOnly), undefined);
      assert.deepEqual(about(db, f.stories.samAndAcme), ["p:sam-lee"]);
      assert.deepEqual(about(db, f.stories.acmeAndRiley), ["p:riley-chen"]);
      assert.deepEqual(about(db, f.stories.lookalike), ["p:sam-lee-2", "c:acme-2"]);
      assert.equal(col(db, `SELECT subject_id FROM news_checks WHERE kind='c'`).length, 0);
      assert.equal(one<{ h: number | null }>(db, `SELECT hint_company_id AS h FROM log_drafts WHERE id=?`, f.acmeDraft).h, null);
      assert.deepEqual(orphans(db), []);
    } finally {
      db.close();
    }
  });
});

describe("deleting: edge cases", () => {
  test("nothing dangles even on a connection with foreign keys off", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      db.pragma("foreign_keys = OFF");
      deleteRecord(db, "person", f.sam);
      deleteRecord(db, "company", f.acme);
      db.pragma("foreign_keys = ON");
      assert.deepEqual(orphans(db), []);
      assert.equal(col(db, `SELECT id FROM opportunities`).length, 5, "deals are never deleted");
    } finally {
      db.close();
    }
  });

  test("an unknown or already deleted record changes nothing", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const snapshot = () => ({
        people: all(db, `SELECT * FROM people ORDER BY id`),
        companies: all(db, `SELECT * FROM companies ORDER BY id`),
        interactions: all(db, `SELECT * FROM interactions ORDER BY id`),
      });
      const before = snapshot();
      for (const id of [0, -1, 1.5, Number.NaN, 999]) {
        assert.equal(deleteRecord(db, "person", id), null, String(id));
        assert.equal(deleteRecord(db, "company", id), null, String(id));
      }
      assert.deepEqual(snapshot(), before);
      assert.ok(deleteRecord(db, "person", f.pat));
      assert.equal(deleteRecord(db, "person", f.pat), null);
    } finally {
      db.close();
    }
  });

  test("a record with nothing linked is just the profile", () => {
    const db = freshDb();
    try {
      const id = Number(db.prepare(`INSERT INTO people (slug, name) VALUES ('jo-park', 'Jo Park')`).run().lastInsertRowid);
      const s = deleteSummary(db, "person", id)!;
      assert.deepEqual(removedLines(s), []);
      assert.deepEqual(keptLines(s), []);
      assert.equal(deletedMessage(s), "Deleted Jo Park");
    } finally {
      db.close();
    }
  });
});

describe("deleting: what the screens say", () => {
  test("the confirmation's lines and the toast for a person", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const s = deleteSummary(db, "person", f.sam)!;
      assert.deepEqual(removedLines(s), [
        "2 logged interactions",
        "2 open to-dos",
        "1 done to-do",
        "1 prep brief",
        "2 connections to other people",
        "1 outreach message",
        "1 earlier version of profile text",
        "2 news stories about them alone",
      ]);
      assert.deepEqual(keptLines(s), ["1 Coach suggestion that named them is kept, without a person"]);
      assert.equal(deletedMessage(s), "Deleted Sam Lee, 2 interactions, 3 to-dos, 1 brief, 2 connections and 1 outreach message · kept 2 deals");
    } finally {
      db.close();
    }
  });

  test("the confirmation's lines and the toast for a company", () => {
    const db = freshDb();
    try {
      const f = seed(db);
      const s = deleteSummary(db, "company", f.acme)!;
      assert.deepEqual(removedLines(s), [
        "1 interaction logged on the company itself (not on a person)",
        "1 open to-do filed on the company alone",
        "1 done to-do filed on the company alone",
        "1 earlier version of profile text",
        "1 news story about it alone",
      ]);
      assert.deepEqual(keptLines(s), [
        "2 people who work there keep their profiles, with no company",
        "2 interactions and 2 to-dos logged with those people stay on their profiles",
      ]);
      assert.equal(deletedMessage(s), "Deleted Acme, 1 interaction and 2 to-dos · kept 2 people and 3 deals");
    } finally {
      db.close();
    }
  });

  test("the toast's message is held behind a random key, for a minute", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-09T12:00:00Z") });
    const key = putFlash("Deleted Sam Lee");
    assert.match(key, /^[0-9a-f]{16}$/);
    assert.notEqual(putFlash("Deleted Sam Lee"), key);
    assert.equal(readFlash(key), "Deleted Sam Lee");
    assert.equal(readFlash(key), "Deleted Sam Lee", "a re-render still finds it");
    assert.equal(readFlash("0123456789abcdef"), null);
    assert.equal(readFlash(undefined), null);
    t.mock.timers.tick(61_000);
    assert.equal(readFlash(key), null);
  });
});
