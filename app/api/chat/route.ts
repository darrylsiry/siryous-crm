import { z } from "zod";
import { askMessages, askSystemPrompt, crmContext, type AskEvent } from "@/lib/chat";
import { LocalUnavailable, RunCancelled, runLocalStream } from "@/lib/llm";
import { getAiSettings, noteAppActivity } from "@/lib/settings";

export const dynamic = "force-dynamic";

/** At most this much of one message, and this many turns, are accepted. */
const MAX_CHARS = 20_000;
const MAX_TURNS = 60;

const Body = z.object({
  messages: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1).max(MAX_CHARS) }))
    .min(1)
    .max(MAX_TURNS),
  useCrm: z.boolean(),
});

/**
 * The Dashboard's Ask bar. Streams the local model's answer as it is written.
 * Always the model chosen in Settings, on this Mac: never the Claude
 * fallback, so a question (and the CRM data with it) stays here. With "Use my
 * CRM data" on, the records of whoever the conversation names are looked up
 * first (lib/chatRecords.ts) and their names sent back as `read`. Stop in the
 * browser aborts the request, which stops the model run.
 */
export async function POST(req: Request) {
  // The session cookie is SameSite=strict, so another site can't use it here;
  // refusing a foreign Origin as well costs nothing.
  const origin = req.headers.get("origin");
  if (origin && originHost(origin) !== req.headers.get("host")) {
    return Response.json({ error: "cross-site request refused" }, { status: 403 });
  }
  let body: z.infer<typeof Body>;
  try {
    body = Body.parse(await req.json());
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  noteAppActivity();

  const model = getAiSettings().model;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (e: AskEvent) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch {
          open = false;
        }
      };
      const started = Date.now();
      try {
        const crm = body.useCrm ? crmContext(body.messages) : null;
        const system = askSystemPrompt(body.useCrm, crm?.snapshot ?? "");
        const messages = askMessages(body.messages, system);
        if (!messages) {
          throw new Error(
            "That message is too long for the AI to read at once. Shorten it, untick “Use my CRM data”, or raise “How much text the AI can read at once” in Settings."
          );
        }
        let thinkingSaid = false;
        await runLocalStream("", {
          messages,
          timeoutMs: 600_000,
          signal: req.signal,
          onEvent: (e) => {
            // Queue and start notes only: the run's own "writing" events repeat the tokens.
            if (e.t === "info" && !/finished in/.test(e.label)) send({ t: "status", label: e.label });
          },
          onToken: (text, kind) => {
            if (kind === "thinking") {
              if (!thinkingSaid) send({ t: "status", label: "Thinking…" });
              thinkingSaid = true;
              send({ t: "thinking", text });
            } else send({ t: "token", text });
          },
        });
        send({ t: "done", model, secs: Math.round((Date.now() - started) / 1000), read: crm?.read ?? [] });
      } catch (err) {
        if (!(err instanceof RunCancelled) && !req.signal.aborted) {
          const reason = err instanceof Error ? err.message : String(err);
          send({
            t: "error",
            message:
              err instanceof LocalUnavailable
                ? err.kind === "model"
                  ? reason
                  : `The AI on this Mac isn't running, so nothing was asked. Open Ollama, then try again. (Detail: ${reason})`
                : reason,
          });
        }
      } finally {
        open = false;
        try {
          controller.close();
        } catch {
          /* already closed by a disconnect */
        }
      }
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

/** The host of an Origin header, or null for "null" and anything unreadable. */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}
