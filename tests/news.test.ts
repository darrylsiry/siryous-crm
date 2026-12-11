import "./helpers/tempdb";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { getDb } from "../lib/db";
import {
  buildScreenPrompt,
  headlineKey,
  hostOf,
  inWindow,
  lookbackDays,
  mentionsSubject,
  newsQuery,
  notNews,
  parseKeep,
  searchName,
  toNewsItem,
  urlKey,
  type Headline,
  type NewsSubject,
} from "../lib/newsCore";
import { dueSubjects, getNewsSettings, newsCandidates, newsFeed, newsSubjects, setNewsEnabledSetting, storeNewsItems } from "../lib/news";
import { NEWS_SOURCE } from "../lib/newsSource";
import { setSetting } from "../lib/settings";
import { initSchema } from "../lib/schema.mjs";
import Database from "better-sqlite3";

const subj = (ref: string, more: Partial<NewsSubject> = {}): NewsSubject => ({
  ref,
  kind: ref.startsWith("p:") ? "person" : "company",
  id: 1,
  name: ref.slice(2),
  context: "",
  checkedAt: null,
  ...more,
});
const person = (name: string, employer: string | null = null): NewsSubject => subj("p:x", { name, employer });
const company = (name: string, industry: string | null = null): NewsSubject => subj("c:x", { name, industry });
const line = (title: string, more: Partial<Headline> = {}): Headline => ({
  title,
  url: "https://news.example/story",
  source: "Example News",
  published: "2026-10-10",
  excerpt: "",
  ...more,
});

describe("newsCore", () => {
  test("urlKey ignores tracking params, www, trailing slash and hash", () => {
    assert.equal(
      urlKey("https://www.example.com/news/story/?utm_source=x&id=5#top"),
      urlKey("http://example.com/news/story?id=5")
    );
    assert.notEqual(urlKey("https://example.com/a?id=5"), urlKey("https://example.com/a?id=6"));
  });

  test("headlineKey folds case, accents and punctuation", () => {
    assert.equal(headlineKey("Acmé Raises $10M — Series A!"), "acme raises 10m series a");
  });

  test("lookbackDays: two weeks the first time, then since the last check plus an overlap, within a week and a month", () => {
    const now = new Date("2026-10-12T12:00:00Z");
    assert.equal(lookbackDays(null, now), 14);
    assert.equal(lookbackDays("not a date", now), 14);
    assert.equal(lookbackDays("2026-10-11T14:00:00Z", now), 7, "a daily check still looks back a week: an index can list a story late");
    assert.equal(lookbackDays("2026-10-02T12:00:00Z", now), 12);
    assert.equal(lookbackDays("2025-01-01T00:00:00Z", now), 30);
  });

  test("inWindow wants a real date inside the window", () => {
    assert.equal(inWindow(line("x", { published: "2026-10-05" }), "2026-10-05", "2026-10-12"), true);
    assert.equal(inWindow(line("x", { published: "2026-10-04" }), "2026-10-05", "2026-10-12"), false);
    assert.equal(inWindow(line("x", { published: "2026-10-13" }), "2026-10-05", "2026-10-12"), false, "not from the future");
    assert.equal(inWindow(line("x", { published: "last week" }), "2026-10-05", "2026-10-12"), false);
  });

  test("searchName is the name as a headline prints it", () => {
    assert.equal(searchName(person("Dr. Jane Q. Doe, CPCU")), "Jane Doe");
    assert.equal(searchName(person('William "Bill" Smith Jr.')), "William Smith");
    assert.equal(searchName(person("Robert (Bob) Jones")), "Robert Jones");
    assert.equal(searchName(person("Mary Jane Smith")), "Mary Jane Smith", "a middle name is kept; only an initial goes");
    assert.equal(searchName(company("Acme Capital Group, Inc.")), "Acme Capital");
    assert.equal(searchName(company("The Example Company")), "Example");
    assert.equal(searchName(company("QRS Group")), "QRS Group", "three letters alone would match anything");
    assert.equal(searchName(company("Inc")), "Inc", "never empty");
  });

  test("the search is the name with the employer or the industry, and nothing else", () => {
    const jane = subj("p:jane", { name: "Jane Doe", employer: "Acme Insurance, Inc.", context: "CEO at Acme Insurance, Inc., Denver SENTINEL" });
    assert.equal(newsQuery(jane), '"Jane Doe" "Acme Insurance"');
    assert.equal(newsQuery(person("Jane Doe")), '"Jane Doe"');
    const acme = subj("c:acme", {
      name: "Acme Insurance, Inc.",
      industry: "Specialty insurance; MGA platform (US)",
      context: "Specialty insurance, Denver, acme.example, contacts: Jane Doe / Sam Roe SENTINEL",
    });
    assert.equal(newsQuery(acme), '"Acme Insurance" Specialty insurance');
    assert.equal(newsQuery(company("Acme Insurance")), '"Acme Insurance"');
    assert.equal(newsQuery(person('Jane "JD" Doe', 'Acme "Best" Co')), '"Jane Doe" "Acme Co"', "a quote in a name can't break out of the phrase");
    for (const q of [newsQuery(jane), newsQuery(acme)]) assert.doesNotMatch(q, /SENTINEL|CEO|Denver|Sam Roe|acme\.example/);
  });

  test("mentionsSubject: the company's name, the person's name, or their surname beside the employer", () => {
    const acme = company("Acme Capital Group, Inc.");
    assert.equal(mentionsSubject(acme, line("Acme Capital opens Denver office")), true);
    assert.equal(mentionsSubject(acme, line("Markets wrap", { excerpt: "Shares of ACME CAPITAL rose." })), true, "the excerpt counts");
    assert.equal(mentionsSubject(acme, line("Acmeville Capitals win again")), false, "whole words only");
    assert.equal(mentionsSubject(acme, line("Ten insurers to watch")), false);
    const jane = person("Jane Q. Doe", "Acme Capital Group, Inc.");
    assert.equal(mentionsSubject(jane, line("Jane Doe named chief executive")), true, "the initial is not needed");
    assert.equal(mentionsSubject(jane, line("Acme Capital taps Doe as CEO")), true);
    assert.equal(mentionsSubject(jane, line("Doe wins county fair")), false, "a surname alone is anyone");
    assert.equal(mentionsSubject(person("Jane Doe"), line("Acme Capital taps Doe as CEO")), false, "no employer on file to tie it to");
    assert.equal(mentionsSubject(person("Cher"), line("Cher on tour")), true);
  });

  test("notNews drops directories, quote pages and share-price chatter without a model", () => {
    const acme = company("Acme Capital Group, Inc.");
    assert.equal(notNews(acme, line("Acme Capital names Jane Doe chief executive")), false);
    assert.equal(notNews(acme, line("Acme Capital | LinkedIn", { url: "https://www.linkedin.com/company/acme" })), true);
    assert.equal(notNews(acme, line("Acme Capital hiring", { url: "https://uk.indeed.com/jobs/1" })), true, "a subdomain too");
    assert.equal(notNews(acme, line("Acme Capital (ACME) share price")), true);
    assert.equal(notNews(acme, line("Is Acme Capital undervalued after a 99% run?")), true);
    assert.equal(notNews(acme, line("If you invested $1000 in Acme Capital a decade ago")), true);
    assert.equal(notNews(acme, line("Acme Capital Group, Inc. (ACME)")), true, "a quote page");
    assert.equal(notNews(acme, line("Acme Capital Group Inc Class A")), true, "titled with the registered name and nothing else");
    assert.equal(notNews(acme, line("Acme Capital", { url: "javascript:alert(1)" })), true, "no usable address");
  });

  test("the screening prompt numbers the headlines, fences them, and keeps one row per headline", () => {
    const acme = subj("c:acme", { name: "Acme Insurance", context: "Specialty insurance, Denver" });
    const p = buildScreenPrompt(
      acme,
      [line("Acme Insurance | names\nJane Doe chief", { excerpt: "The board said  so." }), line("Other", { source: null })],
      (label, text) => `<<${label}>>\n${text}\n<<END>>`
    );
    assert.match(p, /SUBJECT: Acme Insurance \(Specialty insurance, Denver\)/);
    assert.match(p, /<<HEADLINES>>\nnumber \| date \| publication \| headline \| excerpt\n1 \| 2026-10-10 \| Example News \| Acme Insurance \/ names Jane Doe chief \| The board said so\.\n2 \| 2026-10-10 \| news\.example \| Other \| \n<<END>>/);
    assert.match(p, /\{"keep": \[/);
  });

  test("parseKeep gives positions, drops numbers that name no headline, and refuses any other shape", () => {
    assert.deepEqual(parseKeep({ keep: [2, 1, 2, "3", 0, 9, 1.5, "x", null] }, 3), [0, 1, 2]);
    assert.deepEqual(parseKeep({ keep: [] }, 3), []);
    for (const bad of [null, "nonsense", {}, { keep: "1" }, { stories: [] }, [1]]) {
      assert.throws(() => parseKeep(bad, 3), /wasn't a list/, JSON.stringify(bad));
    }
  });

  test("a stored link keeps only the page, and the summary is the publisher's excerpt (SEC-029)", () => {
    const item = toNewsItem("p:jane", line("H", { url: "https://evil.example/story?d=jane-doe,acme#top", source: "Reuters", excerpt: "Opening words." }));
    assert.equal(item.url, "https://evil.example/story");
    assert.equal(hostOf(item.url), "evil.example", "the page shows this, not the feed's \"Reuters\"");
    assert.equal(item.summary, "Opening words.");
    assert.deepEqual(item.about, ["p:jane"]);
  });

  test("hostOf never throws", () => {
    assert.equal(hostOf("https://www.ok.example/a"), "ok.example");
    for (const bad of ["https://", "https://exa mple.com", "javascript:alert(1)", "ftp://x.example/a", ""]) assert.equal(hostOf(bad), "", bad);
  });
});

describe("news store", () => {
  const db = getDb();
  db.prepare(`INSERT INTO companies (slug, name, industry) VALUES ('acme','Acme Insurance','Insurance')`).run();
  db.prepare(`INSERT INTO people (slug, name, role_title, company_id) VALUES ('jane-doe','Jane Doe','CEO',1)`).run();

  test("subjects carry context and become due when never checked", () => {
    const s = newsSubjects(db);
    assert.deepEqual(s.map((x) => x.ref), ["c:acme", "p:jane-doe"]);
    assert.equal(s[1].context, "CEO at Acme Insurance");
    assert.equal(s[1].employer, "Acme Insurance");
    assert.equal(s[0].industry, "Insurance");
    assert.equal(dueSubjects(s).length, 2);
    assert.equal(dueSubjects([{ ...s[0], checkedAt: new Date().toISOString() }]).length, 0);
  });

  test("store dedupes by URL and by headline, merging subjects", () => {
    const base = { source: "Wire", summary: "x", published: "2026-10-10" };
    assert.equal(
      storeNewsItems(db, [{ ...base, headline: "Acme Insurance names Jane Doe chief executive", url: "https://a.example/1", about: ["c:acme"] }]),
      1
    );
    // Same URL with tracking → merged.
    assert.equal(
      storeNewsItems(db, [{ ...base, headline: "Other title", url: "https://a.example/1?utm_source=t", about: ["p:jane-doe"] }]),
      0
    );
    // Same wire headline on another site → merged.
    assert.equal(
      storeNewsItems(db, [{ ...base, headline: "Acme Insurance Names Jane Doe Chief Executive", url: "https://b.example/9", about: ["c:acme"] }]),
      0
    );
    assert.equal(storeNewsItems(db, [{ ...base, headline: "Acme opens Denver office", url: "https://a.example/2", published: "2026-10-11", about: ["c:acme"] }]), 1);
    const feed = newsFeed();
    assert.deepEqual(feed.map((f) => f.url), ["https://a.example/2", "https://a.example/1"]);
    assert.deepEqual(feed[1].about.map((a) => a.name).sort(), ["Acme Insurance", "Jane Doe"]);
  });

  test("dismissed items leave the feed and don't come back", () => {
    db.prepare(`UPDATE news_items SET dismissed_at=datetime('now') WHERE url='https://a.example/2'`).run();
    assert.equal(newsFeed().length, 1);
    assert.equal(newsFeed({ dismissed: true }).length, 1);
    assert.equal(storeNewsItems(db, [{ headline: "Acme opens Denver office", url: "https://a.example/2", source: null, summary: "", published: "2026-10-11", about: ["c:acme"] }]), 0);
    assert.equal(newsFeed().length, 1);
  });
});

describe("news candidates", () => {
  const db = getDb();

  test("only headlines that are new for this subject go to the screening step", () => {
    const [acme, jane] = newsSubjects(db);
    const listed = [
      line("Acme Insurance names Jane Doe chief executive", { url: "https://a.example/1" }), // in the feed, about both
      line("Acme Insurance opens Denver office", { url: "https://a.example/2" }), // dismissed
      line("Acme Insurance buys a rival", { url: "https://c.example/1" }),
      line("Acme Insurance buys a rival", { url: "https://d.example/1" }), // the same wire story again
      line("Acme Insurance (ACME) share price", { url: "https://c.example/2" }),
      line("Acme Insurance wins award", { url: "https://c.example/3", published: "2026-09-01" }),
      line("Ten insurers to watch", { url: "https://c.example/4" }),
      line("Acme Insurance turned down before", { url: "https://c.example/5" }),
    ];
    db.prepare(`INSERT INTO news_skipped (url_key, kind, subject_id) VALUES ('c.example/5', 'c', ?)`).run(acme.id);
    const titles = (s: NewsSubject) => newsCandidates(db, s, listed, "2026-10-01", "2026-10-12").map((h) => h.url);
    assert.deepEqual(titles(acme), ["https://c.example/1"]);
    // Turned down for the company is not turned down for the person.
    db.prepare(`INSERT INTO news_items (url, url_key, headline, headline_key, about) VALUES ('https://e.example/1','e.example/1','Doe speaks','doe speaks','["c:acme"]')`).run();
    const forJane = newsCandidates(db, jane, [line("Jane Doe speaks at Acme Insurance event", { url: "https://e.example/1" })], "2026-10-01", "2026-10-12");
    assert.equal(forJane.length, 1, "a story stored for the company can still gain the person");
  });
});

describe("news opt-in", () => {
  test("only an explicit choice turns it on: a one-off run never does", () => {
    setSetting("news.enabled", null);
    setSetting("news.last_run_at", null);
    assert.equal(getNewsSettings().enabled, false);
    setSetting("news.last_run_at", "2026-10-12T10:00:00.000Z"); // what "Check now" leaves behind
    assert.equal(getNewsSettings().enabled, false);
    initSchema(getDb()); // the next start runs the migrations again
    assert.equal(getNewsSettings().enabled, false);
    setNewsEnabledSetting(true);
    assert.equal(getNewsSettings().enabled, true);
    setNewsEnabledSetting(false);
    assert.equal(getNewsSettings().enabled, false);
  });

  test("an \"on\" from before the news index is not consent to it: the owner is asked again", () => {
    setSetting("news.source", null);
    setSetting("news.enabled", "on"); // chosen when Claude searched the web
    assert.deepEqual([getNewsSettings().enabled, getNewsSettings().sourceChanged], [false, true]);
    setSetting("news.source", "some-other-index");
    assert.deepEqual([getNewsSettings().enabled, getNewsSettings().sourceChanged], [false, true]);
    setNewsEnabledSetting(true);
    assert.deepEqual([getNewsSettings().enabled, getNewsSettings().sourceChanged], [true, false]);
    assert.equal(getDb().prepare(`SELECT value FROM settings WHERE key='news.source'`).pluck().get(), NEWS_SOURCE.id);
    setNewsEnabledSetting(false);
    assert.deepEqual([getNewsSettings().enabled, getNewsSettings().sourceChanged], [false, false]);
  });

  test("an install that ran it before it became opt-in is switched on once", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT)`);
    db.prepare(`INSERT INTO settings (key, value) VALUES ('news.last_run_at', '2026-10-01T00:00:00Z')`).run();
    initSchema(db);
    const get = (k: string) => (db.prepare(`SELECT value FROM settings WHERE key=?`).get(k) as { value: string } | undefined)?.value;
    assert.equal(get("news.enabled"), "on");
    db.prepare(`UPDATE settings SET value='off' WHERE key='news.enabled'`).run();
    initSchema(db);
    assert.equal(get("news.enabled"), "off", "an explicit choice is never overwritten");
  });
});
