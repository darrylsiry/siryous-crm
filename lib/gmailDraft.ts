import fs from "fs";
import os from "os";
import path from "path";
import { GMAIL_GUARD, runClaudeStream, TOOLS } from "./ai";

/**
 * Save an email the CRM wrote as a draft in the owner's Gmail. Never sends.
 *
 * Gmail is reached through the claude.ai Gmail connector, so one short
 * Claude run (Haiku) carries the text to create_draft. The model is only the
 * courier: the run's sole tool is create_draft, and scripts/gmail-guard.mjs
 * ("draft" step) blocks any call whose recipients, subject or text differ
 * from what the CRM wrote to draft.json, and any second draft. What Gmail
 * answered (the draft's id and link) is recorded by the same guard, and that
 * record, not the model's reply, is what says the draft exists.
 *
 * What leaves the machine: the draft itself (recipients, subject, text) goes
 * to Anthropic in the prompt and to Gmail as the draft.
 */

export interface DraftEmail {
  to: string[];
  subject: string;
  body: string;
}

export interface MadeDraft {
  id: string;
  /** Gmail's link to the draft, when it gave one on its own domain. */
  url: string | null;
}

/** The courier run: cheap and quick, since all it does is copy. */
const DRAFT_MODEL = "haiku";

/** A plain email address (the shape Gmail's create_draft requires). */
export function validEmail(s: string): boolean {
  return /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(s);
}

/** Addresses from a comma- or space-separated field; throws on one that isn't an address. */
export function parseRecipients(raw: string): string[] {
  const list = raw
    .split(/[,;\s]+/)
    .map((a) => a.trim())
    .filter(Boolean);
  const bad = list.find((a) => !validEmail(a));
  if (bad) throw new Error(`“${bad}” isn't an email address.`);
  return [...new Set(list.map((a) => a.toLowerCase()))];
}

export function buildDraftPrompt(d: DraftEmail): string {
  return `Your only job: save one email as a Gmail draft, exactly as given. Don't send anything.

Call create_draft exactly once, with these arguments copied exactly — the body character for character, including its line breaks — and nothing else (no cc, bcc, htmlBody or signature):

${JSON.stringify({ to: d.to, subject: d.subject, body: d.body }, null, 2)}

If the call is refused, read why, fix the arguments and call it again. When a draft has been made, reply with the single word DONE.`;
}

/** Gmail's link to the draft, kept only when it points at Gmail itself. */
export function draftLink(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "mail.google.com" ? u.toString() : null;
  } catch {
    return null;
  }
}

export async function createGmailDraft(d: DraftEmail, opts: { signal?: AbortSignal } = {}): Promise<MadeDraft> {
  if (!fs.existsSync(GMAIL_GUARD())) {
    throw new Error("The Gmail guard (scripts/gmail-guard.mjs) is missing, so no draft was made. Update or reinstall the CRM.");
  }
  if (!d.subject.trim() || !d.body.trim()) throw new Error("There's nothing to put in the draft.");
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), "crm-draft-"));
  try {
    fs.writeFileSync(path.join(runDir, "draft.json"), JSON.stringify(d), { mode: 0o600 });
    let reachedGmail = false;
    await runClaudeStream(buildDraftPrompt(d), {
      model: DRAFT_MODEL,
      allowedTools: TOOLS.gmailDraft,
      gmailGuard: { step: "draft", runDir },
      timeoutMs: 300_000,
      signal: opts.signal,
      onEvent: (e) => {
        if (e.t === "gmail") reachedGmail = true;
      },
    });
    let lines: { call?: string; draft?: { id?: unknown; viewUrl?: unknown } | null }[] = [];
    try {
      lines = fs
        .readFileSync(path.join(runDir, "gmail.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    } catch {
      /* no record */
    }
    const made = lines.find((l) => l?.call === "create_draft" && l.draft && typeof l.draft.id === "string");
    if (made?.draft) return { id: String(made.draft.id), url: draftLink(made.draft.viewUrl) };
    if (lines.some((l) => l?.call === "create_draft")) {
      throw new Error("Gmail answered, but the CRM couldn't read a draft in its answer. Look in Gmail's Drafts before trying again.");
    }
    throw new Error(
      reachedGmail
        ? "Gmail didn't make the draft (the call was refused or failed), so nothing was saved. Try again."
        : "The run never reached Gmail, so no draft was made. Is the Gmail connector still connected in Claude?"
    );
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}
