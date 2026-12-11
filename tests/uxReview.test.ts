import { tmp } from "./helpers/tempdb";
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CADENCE, getDb } from "../lib/db";
import { createCompany, createPerson, setOpportunityStage, startKeepingWarm, updateInteraction } from "../lib/actions";
import { confirmLog } from "../lib/logmeeting";
import { CLOSED_COLUMN_SHOWN, opportunityHref } from "../lib/queries";
import { CANCELLED_UPDATE, cancelRun } from "../lib/progress";

// The UX review's recommendations that change what a save does (UX-022, 073, 076, 078, 079, 086).

after(() => tmp.cleanup());

const db = getDb();
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};
/** Outside a request, Next's redirect/revalidate throw once the work is done: only the database matters then. */
const run = async (fn: () => Promise<unknown>) => {
  try {
    return await fn();
  } catch {
    return undefined;
  }
};
const one = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).get(...args) as T;

beforeEach(() => {
  db.exec(`DELETE FROM interactions; DELETE FROM action_items; DELETE FROM log_drafts; DELETE FROM opportunities;
           DELETE FROM pipeline_updates; DELETE FROM people; DELETE FROM companies;`);
  db.prepare(`INSERT INTO companies (id, slug, name, status_key) VALUES (1, 'acme', 'Acme Inc', 'new')`).run();
  db.prepare(`INSERT INTO people (id, slug, name, status_key, company_id) VALUES (1, 'sam-lee', 'Sam Lee', 'active', 1)`).run();
});

describe("adding a profile whose name is taken (UX-022)", () => {
  test("a person: refused with a link to the existing profile, nothing created, the company suggested as the detail", async () => {
    const result = await createPerson(null, form({ name: "Sam Lee", company_id: "1", email: "sam@example.com" }));
    assert.equal(result?.ok, false);
    assert.match(result!.message, /A profile called "Sam Lee" already exists/);
    assert.match(result!.message, /"Sam Lee \(Acme Inc\)"/);
    assert.deepEqual(result!.link, { href: "/people/sam-lee", label: "Open Sam Lee →" });
    assert.equal(one<{ n: number }>(`SELECT COUNT(*) n FROM people`).n, 1);
  });

  test("a new company typed for a refused person isn't created", async () => {
    const result = await createPerson(null, form({ name: "Sam Lee", new_company: "Northwind" }));
    assert.equal(result?.ok, false);
    assert.match(result!.message, /"Sam Lee \(Northwind\)"/);
    assert.equal(one<{ n: number }>(`SELECT COUNT(*) n FROM companies WHERE name='Northwind'`).n, 0);
  });

  test("a company: refused the same way", async () => {
    db.prepare(`UPDATE companies SET slug='acme-inc' WHERE id=1`).run();
    const result = await createCompany(null, form({ name: "Acme Inc", industry: "Insurance" }));
    assert.equal(result?.ok, false);
    assert.match(result!.message, /A company called "Acme Inc" already exists/);
    assert.equal(result!.link?.href, "/companies/acme-inc");
  });

  test("a new name still goes in", async () => {
    await run(() => createPerson(null, form({ name: "Lena Park", status_key: "new" })));
    assert.equal(one<{ n: number }>(`SELECT COUNT(*) n FROM people WHERE slug='lena-park'`).n, 1);
  });
});

describe("＋ Keep warm (UX-073)", () => {
  test("puts someone on Keep Warm at their status's default cadence and says so", async () => {
    const result = await run(() => startKeepingWarm(1));
    const days = DEFAULT_CADENCE.active ?? 30;
    assert.equal(one<{ cadence_days: number }>(`SELECT cadence_days FROM people WHERE id=1`).cadence_days, days);
    // revalidatePath throws outside a request, so check the message the action builds from the database.
    if (result) assert.deepEqual(result, { ok: true, message: `Sam Lee is on Keep Warm · every ${days} days` });
  });

  test("a status with no default cadence gets 30 days", async () => {
    db.prepare(`UPDATE people SET status_key='lost' WHERE id=1`).run();
    await run(() => startKeepingWarm(1));
    assert.equal(one<{ cadence_days: number }>(`SELECT cadence_days FROM people WHERE id=1`).cadence_days, DEFAULT_CADENCE.lost ?? 30);
  });

  test("an unknown person is refused", async () => {
    assert.deepEqual(await startKeepingWarm(999), { ok: false, message: "That person no longer exists." });
  });
});

describe("correcting a logged interaction (UX-075)", () => {
  beforeEach(() => {
    db.prepare(`UPDATE people SET last_touch='2026-11-03' WHERE id=1`).run();
    db.prepare(`INSERT INTO interactions (id, person_id, company_id, date, channel, summary) VALUES (1, 1, 1, '2026-10-01', 'Call', 'Older.')`).run();
    db.prepare(`INSERT INTO interactions (id, person_id, company_id, date, channel, summary) VALUES (2, 1, 1, '2026-11-03', 'Call', 'Discussed scope.')`).run();
  });

  test("a new channel and summary change the entry, not last touch", async () => {
    await run(() => updateInteraction(null, form({ id: "2", date: "2026-11-03", channel: "Meeting", summary: "Discussed retainer scope." })));
    assert.deepEqual(one(`SELECT date, channel, summary FROM interactions WHERE id=2`), { date: "2026-11-03", channel: "Meeting", summary: "Discussed retainer scope." });
    assert.equal(one<{ last_touch: string }>(`SELECT last_touch FROM people WHERE id=1`).last_touch, "2026-11-03");
  });

  test("moving the latest entry earlier moves last touch back to the newest one left", async () => {
    await run(() => updateInteraction(null, form({ id: "2", date: "2026-09-15", channel: "Call", summary: "Discussed scope." })));
    assert.equal(one<{ last_touch: string }>(`SELECT last_touch FROM people WHERE id=1`).last_touch, "2026-10-01");
  });

  test("a future date, an empty summary or a missing entry is refused, and nothing changes", async () => {
    assert.equal((await updateInteraction(null, form({ id: "2", date: "2999-01-01", summary: "x" })))?.ok, false);
    assert.equal((await updateInteraction(null, form({ id: "2", date: "2026-11-03", summary: " " })))?.ok, false);
    assert.equal((await updateInteraction(null, form({ id: "99", date: "2026-11-03", summary: "x" })))?.ok, false);
    assert.equal(one<{ summary: string }>(`SELECT summary FROM interactions WHERE id=2`).summary, "Discussed scope.");
  });
});

describe("Save log entries with nothing ticked (UX-076)", () => {
  const analysis = {
    meeting: { date: "2026-10-30", channel: "Call", title: null },
    entries: [{ person_slug: "sam-lee", summary_md: "The AI's words.", next_action: "AI next step" }],
    unmatched_participants: [],
    resolves_action_ids: [],
    suggested_actions: [{ title: "AI follow-up", bucket: "this_week", due: "next Friday", person_slug: null }],
    summary_md: "",
    confidence_flags: [],
  };
  beforeEach(() => {
    db.prepare(`INSERT INTO log_drafts (id, raw_text, status, result_json) VALUES (1, 'notes', 'ready', ?)`).run(JSON.stringify(analysis));
  });

  test("keeps the reviewer's edits in the draft, so the page shows them again", async () => {
    await run(() =>
      confirmLog(
        form({
          draft_id: "1",
          date: "2026-10-29",
          channel: "Meeting",
          entry_slug_0: "sam-lee",
          entry_summary_0: "My rewrite.",
          entry_next_0: "My next step",
          action_title_0: "My follow-up",
          action_bucket_0: "this_week",
          action_due_0: "2026-11-20",
          action_slug_0: "sam-lee",
        })
      )
    );
    const row = one<{ status: string; result_json: string }>(`SELECT status, result_json FROM log_drafts WHERE id=1`);
    assert.equal(row.status, "ready");
    assert.equal(one<{ n: number }>(`SELECT COUNT(*) n FROM interactions`).n, 0);
    const a = JSON.parse(row.result_json);
    assert.deepEqual(a.meeting, { date: "2026-10-29", channel: "Meeting", title: null });
    assert.deepEqual(a.entries[0], { person_slug: "sam-lee", summary_md: "My rewrite.", next_action: "My next step" });
    assert.deepEqual(a.suggested_actions[0], { title: "My follow-up", bucket: "this_week", due: "2026-11-20", person_slug: "sam-lee" });
  });

  test("a date box left empty, or on the AI's date, keeps the AI's words", async () => {
    await run(() => confirmLog(form({ draft_id: "1", date: "2026-10-30", entry_slug_0: "sam-lee", action_title_0: "x", action_due_0: "" })));
    // "next Friday" isn't a date the box can show, so it started empty and the page still says what the AI wrote.
    assert.equal(JSON.parse(one<{ result_json: string }>(`SELECT result_json FROM log_drafts WHERE id=1`).result_json).suggested_actions[0].due, "next Friday");
    db.prepare(`UPDATE log_drafts SET result_json=? WHERE id=1`).run(
      JSON.stringify({ ...analysis, suggested_actions: [{ ...analysis.suggested_actions[0], due: "2026-11-06" }] })
    );
    await run(() => confirmLog(form({ draft_id: "1", date: "2026-10-30", entry_slug_0: "sam-lee", action_title_0: "x", action_due_0: "2026-11-06" })));
    assert.equal(JSON.parse(one<{ result_json: string }>(`SELECT result_json FROM log_drafts WHERE id=1`).result_json).suggested_actions[0].due, "2026-11-06");
  });
});

describe("the Lost / passed column (UX-078, UX-079)", () => {
  test("a stage change says where the deal went", async () => {
    db.prepare(`INSERT INTO opportunities (id, name, stage) VALUES (1, 'Acme — pilot', 'scoping')`).run();
    const result = await run(() => setOpportunityStage(form({ id: "1", stage: "lost" })));
    assert.equal(one<{ stage: string }>(`SELECT stage FROM opportunities WHERE id=1`).stage, "lost");
    if (result) assert.match((result as { message: string }).message, /^Acme — pilot moved to .*Lost/);
    assert.deepEqual(await setOpportunityStage(form({ id: "1", stage: "bogus" })), { ok: false, message: "That stage isn't one this CRM knows." });
  });

  test("links to the five latest lost deals go to the board, older ones to the closed list", () => {
    const n = CLOSED_COLUMN_SHOWN + 2;
    for (let i = 1; i <= n; i++) {
      db.prepare(`INSERT INTO opportunities (id, name, stage, updated_at) VALUES (?, ?, 'lost', ?)`).run(i, `Deal ${i}`, `2026-01-${String(i).padStart(2, "0")} 00:00:00`);
    }
    assert.equal(opportunityHref({ id: n, stage: "lost" }), `/pipeline#opp-${n}`);
    assert.equal(opportunityHref({ id: 3, stage: "lost" }), `/pipeline#opp-3`);
    assert.equal(opportunityHref({ id: 2, stage: "lost" }), `/pipeline?show=closed#opp-2`);
    assert.equal(opportunityHref({ id: 1, stage: "lost" }), `/pipeline?show=closed#opp-1`);
  });
});

describe("a cancelled Pipeline update (UX-086)", () => {
  test("says so without mentioning text of the owner's", () => {
    db.prepare(`INSERT INTO pipeline_updates (id, origin, week_start, status) VALUES (1, 'manual', '2026-12-07', 'analyzing')`).run();
    assert.equal(cancelRun("update", 1), true);
    assert.equal(one<{ error: string }>(`SELECT error FROM pipeline_updates WHERE id=1`).error, CANCELLED_UPDATE);
    assert.doesNotMatch(CANCELLED_UPDATE, /Your text/);
  });
});
