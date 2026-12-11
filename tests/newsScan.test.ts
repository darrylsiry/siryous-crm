import { tmp } from "./helpers/tempdb";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { getDb } from "../lib/db";
import { newsBackingOff, newsEnabled, newsRetryAt, runNewsScan, setNewsEnabledSetting } from "../lib/news";
import { getSetting, setSetting } from "../lib/settings";

// A stand-in for the Claude CLI that only records that it ran: a scan must
// never start it unless the owner clicked "Check now" with Ollama down.
const runsFile = path.join(tmp.dir, "claude-runs.txt");
const bin = path.join(tmp.dir, "fake-claude");
fs.writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\necho run >> "${runsFile}"\necho '{"type":"result","result":"{\\"keep\\": [1]}","is_error":false}'\n`, { mode: 0o755 });
process.env.CLAUDE_BIN = bin;
const claudeRuns = () => (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8").trim().split("\n").length : 0);

// A stub news index: records each search and answers with feed(search).
const rss = (items: string) => `<?xml version="1.0"?><rss version="2.0"><channel>${items}</channel></rss>`;
const story = (title: string, url: string, excerpt = "") =>
  `<item><title>${title}</title><link>${url}</link><description>${excerpt}</description><pubDate>${new Date().toUTCString()}</pubDate><News:Source>Example News</News:Source></item>`;
let searches: string[] = [];
let feed: (search: string, res: http.ServerResponse) => void = (_q, res) => res.end(rss(""));
const index = http.createServer((req, res) => {
  const q = new URL(req.url ?? "", "http://x").searchParams.get("q") ?? "";
  searches.push(q);
  feed(q, res);
});

// A stub Ollama: the model "stub" is pulled; /api/chat answers with chat(prompt).
let prompts: string[] = [];
let chat: (prompt: string) => string = () => '{"keep": []}';
const ollama = http.createServer((req, res) => {
  if (req.url === "/api/tags") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [{ name: "stub:latest" }] }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const prompt = (JSON.parse(body).messages ?? []).map((m: { content: string }) => m.content).join("\n");
    prompts.push(prompt);
    res.end(JSON.stringify({ message: { content: chat(prompt) }, done: true }) + "\n");
  });
});

const PEOPLE = 5;
const count = (table: string) => (getDb().prepare(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;

before(async () => {
  await new Promise<void>((r) => index.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => ollama.listen(0, "127.0.0.1", r));
  process.env.CRM_NEWS_FEED_URL = `http://127.0.0.1:${(index.address() as AddressInfo).port}/news/search`;
});
after(() => {
  index.close();
  ollama.close();
  tmp.cleanup();
});

describe("runNewsScan", () => {
  const db = getDb();
  for (let i = 0; i < PEOPLE; i++) db.prepare(`INSERT INTO people (slug, name) VALUES (?, ?)`).run(`p${i}`, `Person Number${i}`);

  beforeEach(() => {
    for (const t of ["news_checks", "news_items", "news_skipped"]) db.prepare(`DELETE FROM ${t}`).run();
    fs.rmSync(runsFile, { force: true });
    searches = [];
    prompts = [];
    feed = (_q, res) => res.end(rss(""));
    chat = () => '{"keep": []}';
    for (const k of ["news.enabled", "news.source", "news.last_run_at", "news.last_error", "news.stop", "news.fail_streak", "news.failed_at"]) setSetting(k, null);
    setSetting("ai.ollama_url", `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`);
    setSetting("ai.model", "stub");
    setSetting("ai.provider", "local");
    setSetting("ai.fallback", "claude");
  });

  test("everyone is looked up by name, and a look-up that lists nothing is still a check", async () => {
    const r = await runNewsScan(true);
    assert.deepEqual([r.error, r.searched, r.added, r.stopped], [null, PEOPLE, 0, false]);
    assert.deepEqual([...searches].sort(), Array.from({ length: PEOPLE }, (_, i) => `"Person Number${i}"`));
    assert.equal(count("news_checks"), PEOPLE);
    assert.equal(prompts.length, 0, "nothing to screen, so no model ran");
    assert.equal(claudeRuns(), 0);
  });

  test("a kept headline is stored with the publisher's words; a turned-down one is remembered and never screened again", async () => {
    feed = (q, res) =>
      res.end(
        rss(
          q.includes("Number2")
            ? story("Person Number2 named chief executive", "https://a.example/kept?utm_source=x", "The board said so.") +
                story("Person Number2 wins the county fair", "https://a.example/namesake") +
                story("Ten people to watch", "https://a.example/list")
            : ""
        )
      );
    chat = () => '{"keep": [1]}';
    const first = await runNewsScan(true);
    assert.deepEqual([first.error, first.added], [null, 1]);
    assert.equal(prompts.length, 1, "one screening run, for the one person with headlines");
    assert.match(prompts[0], /1 \| .* \| Person Number2 named chief executive \| The board said so\./);
    assert.match(prompts[0], /2 \| .* \| Person Number2 wins the county fair/);
    assert.doesNotMatch(prompts[0], /Ten people to watch/, "a headline that doesn't name them never reaches the model");
    assert.deepEqual(db.prepare(`SELECT url, headline, source, summary, about FROM news_items`).all(), [
      { url: "https://a.example/kept", headline: "Person Number2 named chief executive", source: "Example News", summary: "The board said so.", about: '["p:p2"]' },
    ]);
    assert.deepEqual(db.prepare(`SELECT url_key, kind FROM news_skipped`).all(), [{ url_key: "a.example/namesake", kind: "p" }]);
    const again = await runNewsScan(true);
    assert.deepEqual([again.error, again.added], [null, 0]);
    assert.equal(prompts.length, 1, "nothing new to screen the second time");
    assert.equal(claudeRuns(), 0);
  });

  test("a check now never switches the daily search on", async () => {
    await runNewsScan(true);
    assert.ok(getSetting("news.last_run_at"));
    assert.equal(newsEnabled(), false);
  });

  test("scans that keep checking nobody back off, doubling up to a day; one that checks anyone ends it (CR-048)", async () => {
    const H = 3_600_000;
    assert.equal(newsRetryAt(1, 0), H);
    assert.equal(newsRetryAt(2, 0), 2 * H);
    assert.equal(newsRetryAt(10, 0), 22 * H, "never longer than the daily cycle");
    feed = (_q, res) => ((res.statusCode = 500), res.end("oops"));
    const failed = await runNewsScan(true);
    assert.match(failed.error ?? "", /answered with an error \(HTTP 500\)/);
    assert.equal(searches.length, 3, "three failures in a row end the scan");
    await runNewsScan(true);
    assert.equal(getSetting("news.fail_streak"), "2");
    assert.equal(newsBackingOff(), true, "the background loop waits");
    assert.equal(newsBackingOff(Date.now() + 2 * H + 1000), false);
    feed = (_q, res) => res.end(rss(""));
    await runNewsScan(true);
    assert.equal(getSetting("news.fail_streak"), null);
    assert.equal(newsBackingOff(), false);
  });

  test("an index that turns requests away ends the scan at once, and nobody is marked checked", async () => {
    feed = (_q, res) => ((res.statusCode = 429), res.end("slow down"));
    const r = await runNewsScan(true);
    assert.match(r.error ?? "", /turning requests away/);
    assert.equal(searches.length, 1, "no second request");
    assert.equal(count("news_checks"), 0);
    assert.match(getSetting("news.last_error") ?? "", /turning requests away/);
    assert.doesNotMatch(getSetting("news.last_error") ?? "", /Person/, "an error never names a contact");
  });

  test("a screening answer of the wrong shape fails that person only: they are not marked checked, and nothing is stored", async () => {
    feed = (q, res) => res.end(rss(q.includes("Number2") ? story("Person Number2 named chief executive", "https://a.example/1") : ""));
    chat = () => '{"stories": []}';
    const r = await runNewsScan(true);
    assert.match(r.error ?? "", /wasn't a list/);
    assert.equal(r.searched, PEOPLE - 1);
    assert.equal(count("news_checks"), PEOPLE - 1);
    assert.equal(count("news_items") + count("news_skipped"), 0);
  });

  test("with the AI on this Mac unavailable, an unattended scan sends no names anywhere and never turns to Claude", async () => {
    setSetting("ai.model", "not-downloaded");
    setNewsEnabledSetting(true);
    const r = await runNewsScan(false);
    assert.match(r.error ?? "", /isn't available .* no names were sent/);
    assert.deepEqual([searches.length, claudeRuns(), count("news_checks")], [0, 0, 0]);
    assert.equal(getSetting("news.fail_streak"), "1", "and it backs off rather than trying every 15 minutes");
  });

  test("a check now may use Claude for the screening when Settings allows it", async () => {
    setSetting("ai.model", "not-downloaded");
    feed = (q, res) => res.end(rss(q.includes("Number2") ? story("Person Number2 named chief executive", "https://a.example/1") : ""));
    const r = await runNewsScan(true);
    assert.deepEqual([r.error, r.added, claudeRuns()], [null, 1, 1]);
    setSetting("ai.fallback", "none");
    db.prepare(`DELETE FROM news_items`).run();
    const off = await runNewsScan(true);
    assert.match(off.error ?? "", /isn't available/);
    assert.equal(claudeRuns(), 1, "not when the fallback is off");
  });

  test("stop takes effect before the next look-up, even on a check now", async () => {
    feed = (_q, res) => {
      setSetting("news.stop", "1");
      res.end(rss(""));
    };
    const r = await runNewsScan(true);
    assert.equal(r.stopped, true);
    assert.equal(searches.length, 1, "the second name never went out");
    assert.equal(count("news_checks"), 1);
    assert.equal(getSetting("news.stop"), null, "the request is cleared once the scan ends");
  });

  test("a scheduled scan stops when daily search is paused, or was only ever turned on for Claude's web search", async () => {
    setNewsEnabledSetting(false);
    assert.equal((await runNewsScan(false)).stopped, true);
    setSetting("news.enabled", "on"); // an old choice, with no news.source beside it
    assert.equal((await runNewsScan(false)).stopped, true);
    assert.equal(searches.length, 0);
    setNewsEnabledSetting(true);
    const r = await runNewsScan(false);
    assert.deepEqual([r.stopped, r.searched], [false, PEOPLE]);
  });
});
