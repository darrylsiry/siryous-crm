import { tmp } from "./helpers/tempdb";
import { after, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createGmailDraft, draftLink, parseRecipients, validEmail } from "../lib/gmailDraft";
import { claudeArgs, TOOLS } from "../lib/ai";

// A stand-in for the Claude CLI that plays the create_draft calls this test
// scripted, running the real guard hooks from --settings around each one, as
// the CLI does: a call the PreToolUse hook blocks never reaches Gmail, and
// the PostToolUse hook records Gmail's answer. Real code, real guard, no tokens.
const file = (name: string) => path.join(tmp.dir, name);
const bin = file("fake-claude.mjs");
fs.writeFileSync(
  bin,
  `#!${process.execPath}
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const dir = ${JSON.stringify(tmp.dir)};
let prompt = "";
for await (const c of process.stdin) prompt += c;
const args = process.argv.slice(2);
fs.writeFileSync(dir + "/args.txt", args.join("\\n"));
fs.writeFileSync(dir + "/prompt.txt", prompt);
const play = JSON.parse(fs.readFileSync(dir + "/play.json", "utf8"));
const at = args.indexOf("--settings");
const hooks = at < 0 ? {} : JSON.parse(args[at + 1]).hooks;
const run = (event, input) => {
  const h = hooks[event]?.[0]?.hooks?.[0];
  const r = h ? spawnSync("/bin/sh", ["-c", h.command], { input: JSON.stringify({ hook_event_name: event, ...input }) }) : { status: 0, stderr: "" };
  return { status: r.status, why: String(r.stderr ?? "") };
};
const refusals = [];
for (const c of play.calls ?? []) {
  // As the real CLI does, the model's tool call is streamed before the hook decides on it.
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: c.tool, input: c.input }] } }));
  const pre = run("PreToolUse", { tool_name: c.tool, tool_input: c.input });
  if (pre.status === 2) { refusals.push(pre.why); continue; }
  run("PostToolUse", { tool_name: c.tool, tool_input: c.input, tool_response: c.response });
}
fs.writeFileSync(dir + "/refusals.json", JSON.stringify(refusals));
console.log(JSON.stringify({ type: "result", result: "DONE", is_error: false }));
`,
  { mode: 0o755 }
);
process.env.CLAUDE_BIN = bin;

after(() => tmp.cleanup());

const DRAFT = "mcp__claude_ai_Gmail__create_draft";
const email = {
  to: ["partner@example.com"],
  subject: "Pipeline update — week of December 7",
  body: "Hi,\n\nThings are moving — two deals look close.\n\nWHERE THINGS STAND\n\nIn conversation (1)\n• Acme “strategy”\n  Next: send the proposal.",
};
const answer = (id = "r-123", viewUrl = `https://mail.google.com/mail/#drafts?compose=${id}`) => JSON.stringify({ id, threadId: "t-1", viewUrl });
const play = (calls: { tool?: string; input: Record<string, unknown>; response?: string }[]) =>
  fs.writeFileSync(file("play.json"), JSON.stringify({ calls: calls.map((c) => ({ tool: DRAFT, response: answer(), ...c })) }));
const refusals = (): string[] => JSON.parse(fs.readFileSync(file("refusals.json"), "utf8"));
const args = () => fs.readFileSync(file("args.txt"), "utf8").split("\n");
const flag = (a: string[], name: string) => a[a.indexOf(name) + 1];

describe("createGmailDraft", () => {
  beforeEach(() => fs.rmSync(file("refusals.json"), { force: true }));

  test("an exact copy becomes a draft; Gmail's own answer is what counts", async () => {
    play([{ input: { ...email } }]);
    const made = await createGmailDraft(email);
    assert.equal(made.id, "r-123");
    assert.equal(made.url, "https://mail.google.com/mail/#drafts?compose=r-123");
    assert.deepEqual(refusals(), []);
  });

  test("runs on the cheap model with create_draft as its only Gmail tool, and nothing that sends", async () => {
    play([{ input: { ...email } }]);
    await createGmailDraft(email);
    const a = args();
    assert.equal(flag(a, "--model"), "haiku");
    assert.equal(flag(a, "--allowedTools"), DRAFT);
    const denied = flag(a, "--disallowedTools").split(",");
    for (const t of ["send_message", "reply", "forward", "update_draft", "delete_draft", "trash_thread"]) assert.ok(denied.includes(`mcp__claude_ai_Gmail__${t}`), t);
    assert.ok(!denied.includes(DRAFT));
    assert.ok(denied.includes("WebFetch") && denied.includes("mcp__claude_ai_Google_Drive"));
    const hook = JSON.parse(flag(a, "--settings")).hooks.PreToolUse[0].hooks[0].command;
    assert.match(hook, /gmail-guard\.mjs' 'draft' '.*crm-draft-[^']*' \|\| exit 2$/);
    const prompt = fs.readFileSync(file("prompt.txt"), "utf8");
    assert.ok(prompt.includes(JSON.stringify(email.body)), "the text is given as an exact JSON string");
  });

  test("a changed word is refused with where it differs; a corrected second try goes through", async () => {
    play([{ input: { ...email, body: email.body.replace("two deals", "three deals") } }, { input: { ...email } }]);
    const made = await createGmailDraft(email);
    assert.equal(made.id, "r-123");
    const why = refusals();
    assert.equal(why.length, 1);
    assert.match(why[0], /differs at character \d+: expected "two deals/);
  });

  test("typography may differ (dashes, curly quotes, trailing spaces); words may not", async () => {
    const plain = email.body.replace("—", "-").replace(/[“”]/g, '"').replace("close.", "close.   ");
    play([{ input: { ...email, body: plain } }]);
    assert.equal((await createGmailDraft(email)).id, "r-123");
  });

  test("anything else is refused: other recipients, cc, a signature, HTML, a second draft, another tool", async () => {
    play([
      { input: { ...email, to: ["someone@else.com"] } },
      { input: { ...email, cc: ["x@example.com"] } },
      { input: { ...email, includeSignature: true } },
      { input: { ...email, htmlBody: "<p>hi</p>" } },
      { tool: "mcp__claude_ai_Gmail__send_message", input: { ...email } },
      { input: { ...email } },
      { input: { ...email }, response: answer("r-second") },
    ]);
    const made = await createGmailDraft(email);
    assert.equal(made.id, "r-123", "only the first allowed call made a draft");
    const why = refusals();
    assert.equal(why.length, 6);
    assert.match(why[0], /"to" must be exactly \["partner@example.com"\]/);
    assert.match(why[1], /leave out "cc"/);
    assert.match(why[2], /includeSignature/);
    assert.match(why[3], /htmlBody/);
    assert.match(why[4], /only call create_draft/);
    assert.match(why[5], /already been made/);
  });

  test("no recipients is allowed (the owner fills it in), but then none may be added", async () => {
    const none = { ...email, to: [] };
    play([{ input: { ...none, to: ["partner@example.com"] } }, { input: { ...none } }]);
    assert.equal((await createGmailDraft(none)).id, "r-123");
    assert.match(refusals()[0], /no recipients/);
  });

  test("no draft made: a clear error, never a silent success", async () => {
    play([{ input: { ...email, body: "something else" } }]);
    await assert.rejects(createGmailDraft(email), /didn't make the draft/);
    play([]);
    await assert.rejects(createGmailDraft(email), /never reached Gmail/);
  });

  test("a link Gmail gives is kept only if it points at Gmail", async () => {
    play([{ input: { ...email }, response: answer("r-9", "https://evil.example/x") }]);
    assert.deepEqual(await createGmailDraft(email), { id: "r-9", url: null });
    assert.equal(draftLink("javascript:alert(1)"), null);
    assert.equal(draftLink("http://mail.google.com/x"), null);
  });

  test("the run's private folder is removed afterwards", async () => {
    play([{ input: { ...email } }]);
    await createGmailDraft(email);
    const dir = flag(args(), "--settings").match(/'draft' '([^']+)'/)![1];
    assert.equal(fs.existsSync(dir), false);
  });
});

describe("recipients", () => {
  test("parses commas, spaces and semicolons; refuses a non-address", () => {
    assert.deepEqual(parseRecipients(""), []);
    assert.deepEqual(parseRecipients("A@x.com, b@y.org;c@z.net"), ["a@x.com", "b@y.org", "c@z.net"]);
    assert.throws(() => parseRecipients("Jane <jane@x.com>"), /isn't an email address/);
    assert.ok(validEmail("first.last+tag@sub.example.co.uk"));
    assert.ok(!validEmail("no-at-sign"));
  });
});

describe("claudeArgs and the draft grant", () => {
  test("granting create_draft opens only create_draft; no other run can draft", () => {
    const denied = (grant: string) => flag(claudeArgs("haiku", grant), "--disallowedTools").split(",");
    assert.ok(!denied(TOOLS.gmailDraft).includes(DRAFT));
    assert.ok(denied(TOOLS.gmailDraft).includes("mcp__claude_ai_Gmail__send_message"));
    for (const grant of [TOOLS.gmailRead, TOOLS.gmailHeaders, TOOLS.gmailMessage]) assert.ok(denied(grant).includes(DRAFT), grant);
    assert.ok(denied("").includes("mcp__claude_ai_Gmail"));
  });
});
