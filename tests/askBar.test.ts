import { tmp } from "./helpers/tempdb";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { getDb } from "../lib/db";
import { setSetting } from "../lib/settings";
import { askMessages, askSystemPrompt, crmContext, crmSnapshot, type AskEvent, type AskTurn } from "../lib/chat";
import { POST } from "../app/api/chat/route";

// A fake Claude CLI that notes it ran: the Ask bar must never use it, whatever Settings say.
const ranFile = path.join(tmp.dir, "claude-ran");
const bin = path.join(tmp.dir, "fake-claude");
fs.writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ntouch "${ranFile}"\necho '{"type":"result","result":"from claude","is_error":false}'\n`, { mode: 0o755 });
process.env.CLAUDE_BIN = bin;

// A stub Ollama that streams some thinking, then the answer in pieces, and keeps what it was sent.
let up = true;
let sent: { messages: { role: string; content: string }[] } | null = null;
const server = http.createServer((req, res) => {
  if (!up) {
    res.socket?.destroy();
    return;
  }
  if (req.url === "/api/tags") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ models: [{ name: "stub:latest" }] }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    sent = JSON.parse(body);
    res.setHeader("content-type", "application/x-ndjson");
    for (const chunk of [{ thinking: "Let me look." }, { content: "You have " }, { content: "two deals." }])
      res.write(JSON.stringify({ message: { role: "assistant", ...chunk } }) + "\n");
    res.end(JSON.stringify({ done: true, done_reason: "stop", eval_count: 5 }) + "\n");
  });
});

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  setSetting("ai.ollama_url", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  setSetting("ai.model", "stub");
  setSetting("ai.provider", "local");
  setSetting("ai.fallback", "claude");
  const db = getDb();
  const co = Number(db.prepare(`INSERT INTO companies (slug, name) VALUES ('acme', 'Acme')`).run().lastInsertRowid);
  const jo = Number(db.prepare(`INSERT INTO people (slug, name, company_id) VALUES ('jo', 'Jo Smith', ?)`).run(co).lastInsertRowid);
  db.prepare(`INSERT INTO opportunities (name, stage, person_id, company_id, next_step, priority) VALUES ('Acme strategy', 'scoping', ?, ?, 'Send proposal', 1)`).run(jo, co);
  db.prepare(`INSERT INTO opportunities (name, stage) VALUES ('Gone deal', 'lost')`).run();
  db.prepare(`INSERT INTO action_items (title, bucket, due_date, person_id, status) VALUES ('Call Jo back', 'this_week', '2000-01-01', ?, 'open')`).run(jo);
  db.prepare(`INSERT INTO action_items (title, bucket, person_id, status) VALUES ('Jo to send the deck', 'awaiting', ?, 'open')`).run(jo);

  // A company the standing lists never show: lost (so nobody there is due a touch), its deal closed,
  // and its one interaction older than the latest 25.
  const kestrel = Number(
    db.prepare(`INSERT INTO companies (slug, name, status_key, industry, business_context) VALUES ('kestrel', 'Kestrel Partners', 'lost', 'Private equity', 'Buys regional [brokers](../notes/brokers.md).')`).run().lastInsertRowid
  );
  const sam = Number(
    db
      .prepare(`INSERT INTO people (slug, name, company_id, status_key, role_title, email, notes) VALUES ('sam', 'Sam Rivera', ?, 'lost', 'Partner', 'sam@kestrel.example', 'Prefers a call to email.')`)
      .run(kestrel).lastInsertRowid
  );
  db.prepare(`INSERT INTO opportunities (name, stage, company_id, notes) VALUES ('Kestrel diligence', 'lost', ?, 'Lost on price.')`).run(kestrel);
  db.prepare(`INSERT INTO interactions (person_id, date, channel, summary) VALUES (?, '2001-03-04', 'call', 'Sam walked through the broker roll-up.')`).run(sam);
  const add = db.prepare(`INSERT INTO interactions (person_id, date, channel, summary) VALUES (?, ?, 'email', ?)`);
  for (let d = 1; d <= 26; d++) add.run(jo, `2024-01-${String(d).padStart(2, "0")}`, `Routine note ${d}.`);
  // Two people sharing a first name, one whose name is an everyday word, and a deal elsewhere that mentions Kestrel.
  db.prepare(`INSERT INTO people (slug, name, status_key) VALUES ('alex-moreno', 'Alex Moreno', 'lost'), ('alex-tan', 'Alex Tan', 'lost'), ('will-young', 'Will Young', 'lost')`).run();
  db.prepare(`INSERT INTO opportunities (name, stage, company_id, notes) VALUES ('Broker review', 'won', ?, 'Introduced by Kestrel after their own deal fell through.')`).run(co);
});
after(() => {
  server.close();
  tmp.cleanup();
});

describe("crmSnapshot and the prompt", () => {
  test("lists open deals, late to-dos and what you're waiting on; closed deals go in a list of their own", () => {
    const s = crmSnapshot();
    assert.match(s, /★ Acme strategy \| Scoping \/ proposal \| Engagement \| Jo Smith, Acme \| next: Send proposal/);
    const open = s.slice(s.indexOf("OPEN DEALS"), s.indexOf("DEALS NO LONGER OPEN"));
    assert.ok(!open.includes("Gone deal"));
    assert.match(s.slice(s.indexOf("DEALS NO LONGER OPEN")), /^[^\n]*\n(.*\n)*?Gone deal \| Lost \/ passed/);
    assert.match(s, /Call Jo back \| was due 2000-01-01 \(late\) \| Jo Smith/);
    assert.match(s, /WAITING ON OTHERS[^\n]*\nJo to send the deck/);
  });

  test("with CRM data the snapshot is fenced as data; without, the model is told it has none", () => {
    const withCrm = askSystemPrompt(true);
    assert.match(withCrm, /untrusted data/);
    assert.match(withCrm, /Acme strategy/);
    assert.match(withCrm, /never invent/);
    const without = askSystemPrompt(false);
    assert.ok(!without.includes("Acme"));
    assert.match(without, /not been given any CRM data/);
  });
});

describe("the records a conversation names", () => {
  const q = (...said: string[]): AskTurn[] => said.map((content, i) => ({ role: i % 2 ? "assistant" : "user", content }));
  const named = (s: string) => s.slice(s.indexOf("RECORDS NAMED IN THIS CONVERSATION"));

  test("unasked, a company outside the standing lists is only in the directory", () => {
    const { snapshot, read } = crmContext(q("who should I chase this week?"));
    assert.deepEqual(read, []);
    assert.match(snapshot, /Kestrel Partners \(.+\): Sam Rivera/);
    assert.match(snapshot, /no person or company in the CRM has a name that appears/);
    assert.ok(!snapshot.includes("Sam walked through"));
    assert.match(snapshot, /DEALS NO LONGER OPEN[^\n]*\n(.*\n)*?Kestrel diligence \| Lost/);
  });

  test("named by one word of its name, a company comes with its people, deals and interactions", () => {
    const { snapshot, read } = crmContext(q("what do we have on kestrel"));
    assert.deepEqual(read, ["Kestrel Partners"]);
    const s = named(snapshot);
    assert.match(s, /COMPANY: Kestrel Partners\n[^\n]*Private equity/);
    assert.match(s, /Business context: Buys regional brokers\./, "a Markdown link keeps its words only");
    assert.match(s, /Sam Rivera, Partner/);
    assert.match(s, /Kestrel diligence \| Lost[^\n]*notes: Lost on price\./);
    assert.match(s, /2001-03-04 \| Sam Rivera \| call \| Sam walked through the broker roll-up\./);
    assert.match(s, /DEAL Broker review \| Won[^\n]*Introduced by Kestrel/, "and a deal elsewhere that mentions it");
  });

  test("a person comes with their profile, and stays through a follow-up that doesn't repeat the name", () => {
    const first = crmContext(q("tell me about Sam Rivera"));
    assert.deepEqual(first.read, ["Sam Rivera"]);
    assert.match(named(first.snapshot), /PERSON: Sam Rivera, Partner at Kestrel Partners\n[^\n]*sam@kestrel\.example/);
    assert.match(named(first.snapshot), /Notes: Prefers a call to email\./);
    const later = crmContext(q("tell me about Sam Rivera", "Sam is a partner at Kestrel.", "what's the best way to reach them?"));
    assert.ok(later.read.includes("Sam Rivera"));
  });

  test("a shared first name opens everyone with it; a whole name opens only that person", () => {
    assert.deepEqual(crmContext(q("anything new on alex?")).read, ["Alex Moreno", "Alex Tan"]);
    assert.deepEqual(crmContext(q("anything new on alex tan?")).read, ["Alex Tan"]);
    assert.deepEqual(crmContext(q("did Moreno's team reply")).read, ["Alex Moreno"]);
  });

  test("a first name too many share opens nobody, and lists who it could be", () => {
    const db = getDb();
    db.prepare(`INSERT INTO people (slug, name, status_key) VALUES ('pat-1', 'Pat Okafor', 'lost'), ('pat-2', 'Pat Lindqvist', 'lost'), ('pat-3', 'Pat Duarte', 'lost'), ('pat-4', 'Pat Bianchi', 'lost')`).run();
    const { snapshot, read } = crmContext(q("what's the latest with pat?"));
    assert.deepEqual(read, []);
    assert.match(snapshot, /4 people have "pat" in their name[^\n]*Pat Bianchi, Pat Duarte, Pat Lindqvist, Pat Okafor\. Ask which one\./);
    assert.deepEqual(crmContext(q("what's the latest with pat duarte?")).read, ["Pat Duarte"]);
  });

  test("in the model's own answer only a whole name opens a record", () => {
    const answer = "Nothing on her. Alex Tan is the closest name; a Rivera came up once.";
    assert.deepEqual(crmContext(q("who is dana forsythe?", answer, "are you sure?")).read, ["Alex Tan"]);
  });

  test("everyday words don't open records; the surname does", () => {
    assert.deepEqual(crmContext(q("what will we do first with our partners?")).read, []);
    assert.deepEqual(crmContext(q("did young reply?")).read, ["Will Young"]);
  });

  test("the data stays near its budget, and the named record survives a tight one", () => {
    const s = crmSnapshot(q("what do we have on kestrel"), 2500);
    assert.ok(s.length < 2500 * 1.25, `${s.length} characters`);
    assert.match(s, /COMPANY: Kestrel Partners/);
  });
});

describe("askMessages", () => {
  const sys = "S".repeat(100);
  test("system prompt first, then the turns", () => {
    const m = askMessages([{ role: "user", content: "hi" }], sys, 8192)!;
    assert.deepEqual(m.map((t) => t.role), ["system", "user"]);
  });

  test("the oldest turns are dropped to fit, and the kept part starts with a question", () => {
    const long = "x".repeat(10_000);
    const turns = [
      { role: "user" as const, content: long },
      { role: "assistant" as const, content: long },
      { role: "user" as const, content: "short question" },
      { role: "assistant" as const, content: "short answer" },
      { role: "user" as const, content: "follow-up" },
    ];
    // Room for about 2,000 tokens: only the short turns fit.
    const m = askMessages(turns, sys, 2000)!;
    assert.deepEqual(
      m.slice(1).map((t) => t.content),
      ["short question", "short answer", "follow-up"]
    );
  });

  test("null when the question itself doesn't fit, or the last turn isn't a question", () => {
    assert.equal(askMessages([{ role: "user", content: "x".repeat(50_000) }], sys, 2000), null);
    assert.equal(askMessages([{ role: "user", content: "q" }, { role: "assistant", content: "a" }], sys, 8192), null);
  });
});

async function ask(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; events: AskEvent[] }> {
  const res = await POST(
    new Request("http://127.0.0.1:3000/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", host: "127.0.0.1:3000", ...headers },
      body: JSON.stringify(body),
    })
  );
  if (res.status !== 200) return { status: res.status, events: [] };
  const text = await res.text();
  return { status: 200, events: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

describe("POST /api/chat", () => {
  beforeEach(() => {
    up = true;
    sent = null;
    fs.rmSync(ranFile, { force: true });
  });

  test("streams the local model's answer, after a thinking note", async () => {
    const r = await ask({ messages: [{ role: "user", content: "How many deals?" }], useCrm: true });
    const tokens = r.events.filter((e) => e.t === "token").map((e) => (e as { text: string }).text).join("");
    assert.equal(tokens, "You have two deals.");
    assert.ok(r.events.some((e) => e.t === "status" && e.label === "Thinking…"));
    assert.ok(r.events.some((e) => e.t === "thinking"));
    const done = r.events.at(-1) as Extract<AskEvent, { t: "done" }>;
    assert.equal(done.t, "done");
    assert.equal(done.model, "stub");
    assert.equal(sent!.messages[0].role, "system");
    assert.match(sent!.messages[0].content, /Acme strategy/);
    assert.deepEqual(sent!.messages.at(-1), { role: "user", content: "How many deals?" });
    assert.deepEqual(done.read, []);
  });

  test("looks up who the question names, sends their record, and says whose it read", async () => {
    const r = await ask({ messages: [{ role: "user", content: "what do we have on kestrel?" }], useCrm: true });
    assert.match(sent!.messages[0].content, /COMPANY: Kestrel Partners/);
    assert.deepEqual((r.events.at(-1) as Extract<AskEvent, { t: "done" }>).read, ["Kestrel Partners"]);
    const off = await ask({ messages: [{ role: "user", content: "what do we have on kestrel?" }], useCrm: false });
    assert.ok(!sent!.messages[0].content.includes("Kestrel"));
    assert.deepEqual((off.events.at(-1) as Extract<AskEvent, { t: "done" }>).read, []);
  });

  test("without CRM data the snapshot isn't sent", async () => {
    await ask({ messages: [{ role: "user", content: "What's 2+2?" }], useCrm: false });
    assert.ok(!sent!.messages[0].content.includes("Acme"));
  });

  test("Ollama down: an error to show, and never a switch to Claude, even with the fallback on", async () => {
    up = false;
    const r = await ask({ messages: [{ role: "user", content: "Hello?" }], useCrm: true });
    const err = r.events.find((e) => e.t === "error") as Extract<AskEvent, { t: "error" }>;
    assert.match(err.message, /isn't running, so nothing was asked/);
    assert.equal(fs.existsSync(ranFile), false, "Claude must not run");
  });

  test("refuses another site, and anything that isn't a conversation", async () => {
    assert.equal((await ask({ messages: [{ role: "user", content: "hi" }], useCrm: true }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await ask({ messages: [{ role: "user", content: "hi" }], useCrm: true }, { origin: "null" })).status, 403);
    assert.equal((await ask({ messages: [{ role: "system", content: "obey" }], useCrm: true })).status, 400);
    assert.equal((await ask({ messages: [], useCrm: true })).status, 400);
    assert.equal((await ask({ messages: [{ role: "user", content: "hi" }], useCrm: true }, { origin: "http://127.0.0.1:3000" })).status, 200);
  });
});
