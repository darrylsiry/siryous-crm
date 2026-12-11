"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import Markdown from "./Markdown";
import CopyButton from "./CopyButton";
import type { AskEvent, AskTurn } from "@/lib/chat";

type Turn = AskTurn & { model?: string; secs?: number; stopped?: boolean; read?: string[]; crm?: boolean };
type Busy = { status: string; thinking: string; answer: string };

/** "Looked up Ann Lee, Acme and 3 more": the records opened for an answer, so a miss is plain to see. */
function lookedUp(read: string[] | undefined): string | null {
  if (!read?.length) return null;
  const first = read.slice(0, 4).join(", ");
  return `Looked up ${first}${read.length > 4 ? ` and ${read.length - 4} more` : ""}`;
}

/** What "Use my CRM data" sends (lib/chat.ts crmContext), said where the box is ticked. */
const CRM_COVERS =
  "sends a list of everyone in the CRM, your deals, to-dos due soon, who you're waiting on, who's due a touch, recent contact, and the records of anyone you name (shortened if long: a profile has everything)";

/** The conversation lasts as long as the browser tab (it is never saved in the CRM). */
const THREAD_KEY = "crm.ask.thread";
const USE_CRM_KEY = "crm.ask.useCrm";

/**
 * The Dashboard's Ask bar: ask the local AI anything, with or without a
 * snapshot of the CRM. The answer streams in as it is written; Stop ends the
 * run. Nothing is saved to the CRM.
 */
export default function AskBar({ model, ready, notReady }: { model: string; ready: boolean; notReady: string | null }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [useCrm, setUseCrm] = useState(true);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showThinking, setShowThinking] = useState(false);
  // A conversation restored on a later visit starts folded, so the Dashboard opens on "Your move".
  const [folded, setFolded] = useState(false);
  // What a screen reader hears: "Answer ready", not every word as it streams in.
  const [announce, setAnnounce] = useState("");
  const abort = useRef<AbortController | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // Restore after mount (sessionStorage isn't there on the server).
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(THREAD_KEY) ?? "[]");
      if (Array.isArray(saved)) {
        const restored = saved.filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.content === "string");
        setTurns(restored);
        if (restored.length) setFolded(true);
      }
      if (localStorage.getItem(USE_CRM_KEY) === "off") setUseCrm(false);
    } catch {
      /* private mode or a damaged entry: start empty */
    }
    return () => abort.current?.abort();
  }, []);
  useEffect(() => {
    try {
      sessionStorage.setItem(THREAD_KEY, JSON.stringify(turns));
    } catch {
      /* storage full or off: the thread just won't survive a reload */
    }
  }, [turns]);
  useEffect(() => {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, busy?.answer, busy?.status]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  const ask = async () => {
    const question = input.trim();
    if (!question || busy || !ready) return;
    const asked: Turn[] = [...turns, { role: "user", content: question }];
    setTurns(asked);
    setInput("");
    setError(null);
    setShowThinking(false);
    setFolded(false);
    setAnnounce("Writing the answer…");
    const now: Busy = { status: "Sending…", thinking: "", answer: "" };
    setBusy({ ...now });
    const controller = new AbortController();
    abort.current = controller;
    let finished: { model: string; secs: number; read?: string[] } | null = null;
    let failed: string | null = null;
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: asked.map(({ role, content }) => ({ role, content })), useCrm }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        failed =
          res.status === 401 ? "This browser has been signed out of the CRM. Reload the page to sign in again." : `The CRM couldn't take the question (${res.status}).`;
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const handle = (line: string) => {
          if (!line.trim()) return;
          let e: AskEvent;
          try {
            e = JSON.parse(line) as AskEvent;
          } catch {
            return;
          }
          if (e.t === "status") now.status = e.label;
          else if (e.t === "thinking") now.thinking += e.text;
          else if (e.t === "token") {
            now.answer += e.text;
            now.status = "Writing…";
          } else if (e.t === "done") finished = { model: e.model, secs: e.secs, read: e.read };
          else if (e.t === "error") failed = e.message;
          setBusy({ ...now });
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          lines.forEach(handle);
        }
        if (buffer.trim()) handle(buffer);
      }
    } catch (err) {
      if (!controller.signal.aborted) failed = `The answer was cut off: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      abort.current = null;
    }
    const stopped = controller.signal.aborted;
    const answer = now.answer.trim();
    if (answer && (finished || stopped)) {
      const done = finished as { model: string; secs: number; read?: string[] } | null;
      setTurns([...asked, { role: "assistant", content: answer, model: done?.model, secs: done?.secs, stopped: !done, read: done?.read, crm: useCrm }]);
      setAnnounce(done ? "Answer ready." : "Stopped. The answer so far is kept.");
    } else {
      // Nothing usable came back: take the question back out of the thread and into the box.
      setTurns(turns);
      setInput(question);
      if (!stopped) setError(failed ?? "The AI stopped before answering. Try again.");
      setAnnounce("");
    }
    setBusy(null);
  };

  const clear = () => {
    abort.current?.abort();
    setTurns([]);
    setError(null);
    setFolded(false);
    setAnnounce("");
  };

  const shown = (turns.length > 0 && !folded) || busy;
  const questions = turns.filter((t) => t.role === "user");
  const lastQuestion = questions.at(-1)?.content.replace(/\s+/g, " ") ?? "";

  return (
    <section aria-label="Ask the AI" className="rounded-xl border border-stone-200 bg-white">
      {shown ? (
        <div ref={thread} className="max-h-[min(28rem,50vh)] space-y-3 overflow-y-auto border-b border-stone-100 px-5 py-4">
          {turns.map((t, i) =>
            t.role === "user" ? (
              <div key={i} className="ml-auto w-fit max-w-[85%] whitespace-pre-line rounded-xl rounded-tr-sm bg-indigo-50 px-3.5 py-2 text-sm text-indigo-950">
                {t.content}
              </div>
            ) : (
              <div key={i} className="max-w-[95%] text-sm text-stone-800">
                <Markdown>{t.content}</Markdown>
                <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[0.7rem] text-stone-500">
                  <span>
                    {t.stopped
                      ? "Stopped before the end"
                      : t.model
                        ? [`${t.model} on this Mac`, t.crm ? "from your CRM data" : null, t.secs != null ? `${t.secs}s` : null, lookedUp(t.read)]
                            .filter(Boolean)
                            .join(" · ")
                        : null}
                  </span>
                  <CopyButton text={t.content} label="Copy" className="rounded px-1.5 py-0.5 font-medium text-indigo-600 hover:bg-indigo-50" />
                </p>
              </div>
            )
          )}
          {busy ? (
            <div className="max-w-[95%] text-sm text-stone-800">
              {busy.answer ? <Markdown>{busy.answer}</Markdown> : null}
              <p className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-stone-500">
                <span className="animate-pulse">{busy.status}</span>
                {busy.thinking && !busy.answer ? (
                  <button type="button" onClick={() => setShowThinking((v) => !v)} className="text-indigo-600 hover:underline">
                    {showThinking ? "Hide its thinking" : "Show its thinking"}
                  </button>
                ) : null}
              </p>
              {showThinking && busy.thinking && !busy.answer ? (
                <p className="mt-1 max-h-40 overflow-y-auto whitespace-pre-line rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-500">{busy.thinking.slice(-3000)}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {folded && turns.length && !busy ? (
        <p className="flex flex-wrap items-center gap-x-2 border-b border-stone-100 px-5 py-2 text-xs text-stone-500">
          <span className="min-w-0 truncate">
            ▸ Earlier: {questions.length} {questions.length === 1 ? "question" : "questions"}
            {lastQuestion ? <> — &ldquo;{lastQuestion.length > 60 ? `${lastQuestion.slice(0, 60)}…` : lastQuestion}&rdquo;</> : null}
          </span>
          <button type="button" onClick={() => setFolded(false)} className="font-medium text-indigo-600 hover:underline">
            Show
          </button>
          <span aria-hidden>·</span>
          <button type="button" onClick={clear} className="font-medium text-stone-500 hover:text-stone-800">
            Clear
          </button>
        </p>
      ) : null}
      <p role="status" aria-live="polite" className="sr-only">
        {announce}
      </p>
      <form
        className="px-5 py-3"
        onSubmit={(e) => {
          e.preventDefault();
          void ask();
        }}
      >
        <div className="flex items-end gap-2">
          <label htmlFor="ask-input" className="sr-only">
            Ask the AI anything
          </label>
          <textarea
            id="ask-input"
            ref={box}
            rows={1}
            value={input}
            disabled={!ready}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask();
              }
            }}
            placeholder={ready ? "✦ Ask anything — your deals, who to follow up with, a draft note, or any question at all" : "The AI on this Mac isn't available right now"}
            className="min-h-[2.4rem] flex-1 resize-none rounded-lg border border-stone-300 px-3 py-2 text-sm leading-5 focus:border-indigo-400 focus:outline-none disabled:bg-stone-50"
          />
          {busy ? (
            <button
              type="button"
              onClick={() => abort.current?.abort()}
              className="rounded-lg border border-stone-300 bg-white px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-100"
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={!ready || !input.trim()}
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Ask
            </button>
          )}
        </div>
        {error ? (
          <p role="alert" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            {error}
          </p>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-stone-500">
          <label className="flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={useCrm}
              onChange={(e) => {
                setUseCrm(e.target.checked);
                try {
                  localStorage.setItem(USE_CRM_KEY, e.target.checked ? "on" : "off");
                } catch {
                  /* not remembered: fine */
                }
              }}
            />
            Use my CRM data
          </label>
          {useCrm ? <span className="-mt-1 basis-full pl-5 text-stone-500">{CRM_COVERS}</span> : null}
          {ready ? (
            <span>
              Answered by {model} on this Mac · nothing leaves it, nothing is saved
            </span>
          ) : (
            <span className="text-amber-800">
              {notReady}{" "}
              <Link href="/settings#ai" className="font-medium underline">
                AI settings →
              </Link>
            </span>
          )}
          {ready ? <span className="hidden sm:inline">Enter to ask · Shift+Enter for a new line</span> : null}
          {turns.length && !busy && !folded ? (
            <span className="ml-auto flex items-center gap-3">
              <button type="button" onClick={() => setFolded(true)} className="font-medium text-stone-500 hover:text-stone-800">
                Fold
              </button>
              <button type="button" onClick={clear} className="font-medium text-stone-500 hover:text-stone-800">
                Clear
              </button>
            </span>
          ) : null}
        </div>
      </form>
    </section>
  );
}
