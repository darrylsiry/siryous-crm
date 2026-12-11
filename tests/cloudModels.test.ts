import { tmp } from "./helpers/tempdb";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { getSetting, setSetting } from "../lib/settings";
import { canWrite, cloudModelMessage, listOllamaModels, localAvailable, LocalUnavailable, looksLikeCloudModel, runLocalStream } from "../lib/llm";
import { getAiStatus, routeUsable } from "../lib/aiStatus";
import { aiOffExplanation } from "../components/AiStatusBanner";
import { saveAiSettings, useModel } from "../lib/settingsActions";
import { POST } from "../app/api/chat/route";
import type { AskEvent } from "../lib/chat";

// A fake Claude CLI that notes it ran: a refused cloud model must not quietly go there instead.
const ranFile = path.join(tmp.dir, "claude-ran");
const bin = path.join(tmp.dir, "fake-claude");
fs.writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\ntouch "${ranFile}"\necho '{"type":"result","result":"from claude","is_error":false}'\n`, { mode: 0o755 });
process.env.CLAUDE_BIN = bin;

// A stub Ollama listing one model on this Mac and two of Ollama's cloud models: one named the way
// Ollama names them, one renamed (its entry still carries the remote host). It counts chat calls.
let withLocal = true;
let chats = 0;
const server = http.createServer((req, res) => {
  if (req.url === "/api/tags") {
    res.setHeader("content-type", "application/json");
    const models = [
      { name: "big-remote:cloud", size: 338, remote_model: "big-remote", remote_host: "https://ollama.com:443", details: { parameter_size: "756b" } },
      { name: "renamed:latest", size: 338, remote_model: "big-remote", remote_host: "https://ollama.com:443" },
      { name: "embedder:latest", size: 274_000_000, capabilities: ["embedding"] },
      ...(withLocal ? [{ name: "stub:latest", size: 5_000_000_000, capabilities: ["completion"], details: { parameter_size: "9B" } }] : []),
    ];
    res.end(JSON.stringify({ models }));
    return;
  }
  chats++;
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/x-ndjson");
    res.end(JSON.stringify({ message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" }) + "\n");
  });
});
let base = "";

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
  withLocal = true;
  chats = 0;
  fs.rmSync(ranFile, { force: true });
  setSetting("ai.ollama_url", base);
  setSetting("ai.model", "stub");
  setSetting("ai.provider", "local");
  setSetting("ai.fallback", "none");
  setSetting("coach.provider", null);
  setSetting("coach.model", null);
});

function form(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

describe("telling Ollama's cloud models from this Mac's", () => {
  test("by the tag Ollama gives them", () => {
    for (const name of ["glm-5.2:cloud", "gpt-oss:120b-cloud", " qwen3-coder:480b-CLOUD "]) assert.equal(looksLikeCloudModel(name), true, name);
    for (const name of ["gemma4:26b", "cloudberry:7b", "stub", "stub:latest"]) assert.equal(looksLikeCloudModel(name), false, name);
  });

  test("the model list keeps only this Mac's models, and names the cloud ones apart", async () => {
    const { local, cloud } = await listOllamaModels(base);
    assert.deepEqual(
      local.map((m) => m.name),
      ["embedder:latest", "stub:latest"]
    );
    assert.deepEqual(cloud, ["big-remote:cloud", "renamed:latest"]);
    // An embedding-only model is on this Mac but can't write, so it's never a one-click choice.
    assert.deepEqual(
      local.filter(canWrite).map((m) => m.name),
      ["stub:latest"]
    );
    assert.equal(canWrite({}), true, "older Ollama versions don't say, so don't guess");
    assert.equal(canWrite({ capabilities: ["completion", "embedding"] }), true);
  });
});

describe("a cloud model is never run", () => {
  test("the health check refuses it, by name and by Ollama's remote host", async () => {
    for (const model of ["big-remote:cloud", "renamed", "some-other:cloud"]) {
      const h = await localAvailable(model);
      assert.equal(h.ok, false, model);
      if (!h.ok) {
        assert.equal(h.kind, "model");
        assert.equal(h.reason, cloudModelMessage(model));
      }
    }
    assert.deepEqual(await localAvailable("stub"), { ok: true });
  });

  test("a run on one stops before anything is sent to Ollama", async () => {
    setSetting("ai.model", "big-remote:cloud");
    await assert.rejects(runLocalStream("Who is due a call?"), (err: unknown) => err instanceof LocalUnavailable && /Ollama's servers/.test(err.message));
    await assert.rejects(runLocalStream("Who is due a call?", { model: "renamed" }), LocalUnavailable);
    assert.equal(chats, 0);
  });

  test("the Ask bar refuses it and doesn't switch to Claude", async () => {
    setSetting("ai.model", "big-remote:cloud");
    setSetting("ai.fallback", "claude");
    const res = await POST(
      new Request("http://127.0.0.1:3000/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", host: "127.0.0.1:3000" },
        body: JSON.stringify({ messages: [{ role: "user", content: "How many deals?" }], useCrm: true }),
      })
    );
    const events: AskEvent[] = res.status === 200 ? (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    assert.ok(events.some((e) => e.t === "error"), JSON.stringify(events));
    assert.equal(events.some((e) => e.t === "token"), false);
    assert.equal(chats, 0);
    assert.equal(fs.existsSync(ranFile), false);
  });
});

describe("what the screens are told", () => {
  test("the AI status marks a chosen cloud model as unusable and never offers one", async () => {
    setSetting("ai.model", "big-remote:cloud");
    const s = await getAiStatus();
    assert.equal(s.ollama.ok, true);
    assert.equal(s.model.ok, false);
    assert.equal(s.model.isCloud, true);
    assert.equal(s.aiUsable, false);
    assert.deepEqual(
      s.model.available.map((m) => m.name),
      ["embedder:latest", "stub:latest"]
    );
    assert.deepEqual(s.model.cloud, ["big-remote:cloud", "renamed:latest"]);
    // The coach's own choice is judged the same way.
    assert.equal(routeUsable(s, { provider: "local", model: "renamed" }), false);
    assert.equal(routeUsable(s, { provider: "local", model: "stub" }), true);

    const why = aiOffExplanation(s);
    assert.ok(why);
    assert.match(why.text, /big-remote:cloud runs on Ollama's servers, not on this Mac/);
    assert.match(why.text, /Choose a model downloaded to this Mac/);
    assert.equal(why.pull, null, "a model is already downloaded, so nothing to pull");
  });

  test("with nothing that can write downloaded, it suggests a model for this Mac, never the cloud one", async () => {
    withLocal = false;
    setSetting("ai.ollama_url", base.replace("127.0.0.1", "localhost")); // a fresh look, not the cached list
    setSetting("ai.model", "big-remote:cloud");
    const why = aiOffExplanation(await getAiStatus());
    assert.ok(why?.pull);
    assert.equal(looksLikeCloudModel(why.pull.model), false);
    assert.match(why.text, /Download one to this Mac instead/);
  });
});

describe("Settings won't choose one", () => {
  test("saving a cloud model is refused, for the app and for the coach", async () => {
    const r = await saveAiSettings({ ok: true, message: "" }, form({ provider: "local", model: "stub:latest", model_custom: "big-remote:cloud" }));
    assert.equal(r?.ok, false);
    assert.match(r?.message ?? "", /AI model: big-remote:cloud is one of Ollama's cloud models/);
    assert.equal(getSetting("ai.model"), "stub");

    const c = await saveAiSettings({ ok: true, message: "" }, form({ provider: "local", model: "stub:latest", coach_ai: "local:other:cloud" }));
    assert.equal(c?.ok, false);
    assert.match(c?.message ?? "", /Which AI the coach uses: other:cloud/);
    assert.equal(getSetting("coach.model"), null);
  });

  test("the one-click Use button ignores a cloud model", async () => {
    await useModel("big-remote:cloud");
    assert.equal(getSetting("ai.model"), "stub");
  });
});
