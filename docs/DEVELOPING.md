# Developing Siryous CRM

The technical companion to the [README](../README.md), which is written for
people who have never opened a terminal. Everything here assumes you have.
[CLAUDE.md](../CLAUDE.md) has the ground rules for AI coding sessions in this
repository (where the system of record is, how vocabulary and owner config
must be read, what to run before committing).

## Requirements

- **Node 22–26** (`.nvmrc` says 22; `engines` in `package.json` enforces the
  range). `better-sqlite3` ships prebuilt binaries for common platforms
  (macOS arm64/x64, Linux x64, Windows x64 on current Node); anywhere else it
  compiles from source and needs a C++ toolchain — Xcode Command Line Tools on
  macOS, `build-essential` + Python on Linux, Visual Studio Build Tools on
  Windows.
- **[Ollama](https://ollama.com)** with a pulled model for the AI features.
  The default is `gemma4:26b` (~16 GB download, comfortable on 32 GB of RAM);
  `gemma4:12b` or `qwen3:8b` fit a 16 GB machine. Pick whatever Ollama has
  pulled on the Settings page. Without Ollama every non-AI feature still works.
- **Optional: the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code)**
  (`curl -fsSL https://claude.ai/install.sh | bash`, then `claude` → `/login`)
  signed in to a Claude subscription, with the claude.ai Gmail / Google
  Calendar / Google Drive / Zoom connectors enabled (`claude mcp list` shows
  them). Needed only for the steps that fetch external data; everything else
  works from pasted text and CRM data.

Windows and Linux work the same way as macOS from a shell (`npm install`,
`npm run build`, `npm start`). `Start CRM.bat` / `Stop CRM.bat` wrap those for
Windows the way `Start CRM.command` / `Stop CRM.command` do for macOS; the
`.bat` files were written alongside the Mac ones but have not been exercised on
a real Windows machine — treat them as a starting point and report what breaks.

## Run it

```bash
npm install
npm run dev        # Next.js dev server with Turbopack at http://127.0.0.1:3000
```

Production:

```bash
npm run build
npm start          # next start -H 127.0.0.1
```

The server binds to **127.0.0.1 only** (both `dev` and `start` pass
`-H 127.0.0.1`). Use `127.0.0.1`, not `localhost`, in the browser: the access
cookie is host-scoped and the launchers open a `127.0.0.1` sign-in link.

### The launchers

`Start CRM.command` (macOS, double-clickable) is the whole first-run path for
non-technical users, so keep it boring and idempotent. In order it:

1. exits early (just opening the browser) if the CRM already answers:
   `scripts/crm-check.mjs` sends a random nonce to `/api/health` and checks
   the proof (an HMAC of it under this folder's token), so another program on
   port 3000 is never mistaken for it or handed a sign-in code. If something
   else answers, it still tries to start (a program listening on every
   address can leave 127.0.0.1 free) and opens the browser only once the
   check passes; otherwise it says another program has the port;
2. checks `node` and `npm` are on PATH (it prepends `/usr/local/bin`,
   `/opt/homebrew/bin` and `~/.local/bin`) and that Node's major version is
   22–26 (`NODE_MIN`/`NODE_MAX`, kept in step with `engines`), with a
   nodejs.org pointer if not;
3. runs `npm ci --no-audit --no-fund` when `node_modules` is missing or
   `package-lock.json` is newer than `node_modules/.package-lock.json`; then,
   unless that was a fresh install, runs `npm rebuild better-sqlite3` when
   `node -v` differs from the version recorded in
   `node_modules/.crm-node-version` or nothing is recorded there (an install
   older than the stamp), and records the current version;
4. runs `npm run build` when `.next/BUILD_ID` is missing or older than anything
   in `app/`, `lib/`, `components/`, `package.json`, `package-lock.json`,
   `next.config.ts`, `tsconfig.json`, `proxy.ts`, `instrumentation.ts` or
   `postcss.config.mjs`;
5. starts `npm start` under `nohup` with output in `data/server.log`, waits up
   to 60 s for the port, prints the tail of the log on failure, and opens
   `http://127.0.0.1:3000/?once=<one-time code>` so the browser is signed in
   (the token itself never goes in a URL). Dependencies are installed with
   `npm ci`, so the lock file is never rewritten.

The launchers don't load `.env.local` into their own environment (the server
does that itself), but to make the one-time code they call
`createSignInCode()` in `lib/auth.mjs` — the server's own lookup, so the code
is written next to `CRM_DB_PATH` — in a one-off `node -e` that first loads the
`.env*` files with Next.js's loader (`@next/env`, production mode, as
`next start` does); `scripts/crm-check.mjs` loads them the same way. A
`CRM_DB_PATH` set in the launcher's environment wins over `.env.local`, as it
does for the server. If that fails they open the plain URL (the sign-in page).

`Stop CRM.command` stops only the CRM: the TCP 3000 listener whose working
folder (`lsof -d cwd`) is this one; another program on the port is left
running (without `lsof` it `pkill`s Next processes started from this folder). `Start CRM.bat` follows the
same sequence on Windows — the same Node range check, Node stamp and rebuild,
and token lookup — using PowerShell for the timestamp comparisons and
`node scripts\crm-check.mjs` (exit 0, 1 or 2, as on the Mac) to tell whether
the CRM is already running and, after starting it, that it came up (no sign-in code is opened without that), and runs the
server in a separate minimised window (so there is no `data/server.log`; the
error shows in that window); `Stop CRM.bat` checks `/api/health` first, then kills the PID `netstat`
reports on `127.0.0.1:3000`. `Restart CRM.command` / `Restart CRM.bat` run
Stop then Start (the Mac one waits until the CRM's own listener has gone). The `.bat` files, including these steps, have still not been run on a
real Windows machine.

Deploying a code change locally: `./Stop\ CRM.command && ./Start\ CRM.command`
(rebuilds because the source is newer than `BUILD_ID`), or `npm run build &&
npm start`.

## Environment variables

Copy `.env.example` to `.env.local` (gitignored) to change defaults. Everything
is optional, and the AI and backup settings are normally changed on the
Settings page, which stores them in the database and overrides the environment.

`.env.local` is read only by the Next.js app. The scripts — the MCP server,
`import-csv`, `export`, `merge-people` — don't load it, so if you move the
database with `CRM_DB_PATH`, give them the same value (for the MCP server, an
`"env": { "CRM_DB_PATH": "…" }` entry in Claude Desktop's config), or they will
create and use a separate, empty `data/crm.db`.

| Variable | Default | Meaning |
|---|---|---|
| `CRM_AUTH` | `on` | `off` disables the access token (see below). |
| `CRM_DB_PATH` | `data/crm.db` | Where the SQLite database lives. `data/auth-token` and the default backup folder are placed next to it. |
| `CRM_BACKUP_DIR` | `data/backups` next to the DB | Daily backup folder; `off` disables; `~/` is expanded. The Settings page's value wins over this. |
| `LOCAL_LLM_URL` | `http://127.0.0.1:11434` | Ollama endpoint. |
| `LOCAL_LLM_MODEL` | `gemma4:26b` | Model name as Ollama lists it. |
| `LOCAL_LLM_NUM_CTX` | `32768` | Context window passed to Ollama. |
| `LOCAL_LLM_TEMPERATURE` | `0.3` | Sampling temperature. |
| `LOCAL_LLM_ALLOW_REMOTE` | unset | Set to `1` to allow a non-private Ollama host. The prompt carries the whole roster, so the URL guard (`validateOllamaUrl` in `lib/settings.ts`) refuses public hosts otherwise. |
| `AI_PROVIDER` | `local` | `local` or `claude` for the tool-less write steps. |
| `AI_FALLBACK` | `none` | `claude` or `none`: what to do when Ollama is unavailable. Never applies to the Coach, to drafts made from Inbox emails or to the News Feed's unattended scan (`runModel`'s `fallback: false`). |
| `CLAUDE_BIN` | unset | Path to the Claude Code CLI if it isn't on PATH, in `~/.local/bin` or `/opt/homebrew/bin`. |
| `LOCAL_LLM_KEEP_ALIVE` | `1m` | How long Ollama keeps the model loaded after a request (`0` unloads at once); the `ai.keep_alive` setting wins. |
| `OWNER_CONFIG` | `config/owner.json` | Alternative path to the owner profile. |
| `VOCAB_CONFIG` | `config/vocab.json` | Alternative path to the vocabulary overrides. |
| `CRM_NEWS_FEED_URL` | unset | A stub that stands in for the news index, for tests and development. Honoured only for `http://127.0.0.1` or `http://localhost`; anything else is ignored, because the search text holds contacts' names. |
| `CRM_NO_OPEN` | unset | `1` stops the server opening the sign-in link in a browser on first run (the launchers set it because they open it themselves). |
| `PORT` | `3000` | Leave unset. `next start`/`next dev` listen on it, but the launchers, the sign-in cookie and the docs all assume 3000. |
| `NEXT_TELEMETRY_DISABLED` | unset | The launchers and CI set it to `1`. |

## Access token

There are no user accounts. On first start `lib/auth.mjs` generates a random
24-byte token in `data/auth-token` (mode 0600, next to the database, never
leaves the machine). `proxy.ts` (the Next.js middleware, matched on everything
except static assets) checks, in order:

0. the `Host` header must be `127.0.0.1`, `localhost` or `[::1]` (any port),
   else 403 — this stops DNS rebinding, and applies even with `CRM_AUTH=off`;
1. a sign-in link — `?token=` (passed through `normalizeToken()`, so a
   pasted whole link works) or `?once=` (a one-time code from
   `createSignInCode()`, good once for two minutes: the launchers and
   Settings → **Make a sign-in link** use these) → start a session and
   redirect to the clean URL, so the secret never stays in the address bar or
   history. A browser that already has a session keeps it and is just
   redirected;
2. a current session cookie (`crm_auth`, `httpOnly`, `sameSite: strict`) →
   through. Each sign-in gets its own session (`createSession()`): a random
   id, signed with an HMAC of the token, listed with its expiry in
   `data/sessions.json` (0600). The cookie never holds the token (cookies
   aren't separated by port). Each entry is `{created, expires}`. A session
   ends 30 days after its last use (`touchSession()` extends it, at most once
   a day) and never later than 90 days after it was created
   (`SESSION_MAX_DAYS`), when Settings → **Sign out other browsers** runs
   (`endOtherSessions()`), or when the token changes. Settings lists the live
   ones (`listSessions()`). The sign-in box (`/api/signin`) takes the token or
   a pasted one-time link (`?once=…`, `consumeSignInCode()`). A cookie from before sessions, holding the token itself, signs in
   once and is swapped for a session;
3. otherwise → the `/signin` page (API routes get a 401 instead).

The sign-in form posts to `/api/signin`, so a pasted code never lands in the
history. `/api/health` and `/api/signin` need no cookie: `/api/health?nonce=`
answers with `healthProof(nonce)`, an HMAC only a server holding the token can
make, which `scripts/crm-check.mjs` checks for the launchers. The matcher
skips only `/_next/static/`; `/favicon.ico` gets an empty 204 from the proxy
itself (the app has no icon, and the page that would answer instead shows the
sidebar's counts).
Every page also gets a Content-Security-Policy that allows nothing off this
site (no remote images, scripts or requests), plus `nosniff`,
`Referrer-Policy: no-referrer` and `frame-ancestors 'none'`
(`next.config.ts`). Token comparison is constant-time. `Start CRM.command` opens the app with a
one-time code; `npm run dev` / `npm start` print where the token file is (not
the token: the launcher's log is `data/server.log`); the Settings page makes
one-time links for another browser on this Mac and never shows the token. The
data folder, database, WAL, token, sessions, log, backups and exports are made
readable by the owner's account
only (`tightenPermissions()` in `lib/schema.mjs`, the launcher's `umask 077`). The point is not multi-user security — it stops other
software on the same machine, and a web page using **DNS rebinding** against
the loopback address, from reading or changing the CRM. `CRM_AUTH=off` in
`.env.local` disables it (CI does this). Delete the token file and restart to
rotate it.

## How the AI features work

The AI features run on a **local open-weight model** by default (Ollama,
`gemma4:26b` unless configured), with the **locally installed Claude Code CLI**
used only where a step needs data the local model can't reach (Gmail, Calendar,
Zoom, Drive, the web) and as an automatic fallback when Ollama isn't running.
Nothing needs an API key; the Claude steps use the same subscription as Claude
Desktop.

Every feature is split into a *fetch* step (Claude, read-only connector tools)
and a *write* step (local model, no tools). `lib/llm.ts` is the Ollama client
(streaming, context-overflow detection, the URL guard), `runModel` in
`lib/ai.ts` does the local-first / Claude-fallback routing, and
`runWithProgress` in `lib/progress.ts` routes each step by whether it carries a
tool grant and streams a live activity feed to the UI. The one-at-a-time
local-model queue, the in-flight Inbox poll and News scan, and the database
handle live on `globalThis` (`lib/serverState.ts`), so instrumentation, pages
and server actions share them however Next.js bundles those entries.

| Feature | Fetch step (Claude, read-only tools) | Write step (local model) |
|---------|--------------------------------------|--------------------------|
| Intake  | optional web-research digest (checkbox on the form; skipped gracefully if Claude fails) | extract the profile, connections, actions, log entry |
| Log     | paste: none · Zoom / Gmail / Meet (Calendar to identify the meeting, then Drive for its notes doc): retrieve the transcript or thread | write the interaction-log entries |
| Prep    | two separate runs: (1) Calendar + Gmail, no web — what's changed since last touch (and which meeting is next, in auto mode); (2) web only, given just the person's public name/role/company — recent public news. Kept apart so a session that reads your email never holds a tool that can send data out | write the brief |
| Coach   | none | advice, chat replies, closing summary |
| Inbox   | Two Gmail runs on Haiku, each limited by `scripts/gmail-guard.mjs` (a PreToolUse hook passed with `--settings`, `\|\| exit 2` so a hook that can't start blocks too): first the messages delivered to the CRM address since the last check, as headers only (metadata views, never a subject or text); then `get_message`, by id, for the messages Gmail labels SENT. The same script, as a PostToolUse hook, writes what Gmail returned to `<tmp run dir>/gmail.jsonl` (0600, removed after the run), and that record is all the CRM reads (`GmailRecordSchema` / `parseGmailRecord` in `lib/schemas.ts`): the model's reply is ignored, so a message can't make it misreport a sender, and a run that never reached Gmail doesn't count. Anyone else's is stored as ignored, headers only. A listed owner address without SENT could be a forged From, so it is stored as `held`, headers only, until the owner clicks **Read this email** (`readHeldMessage`, one more such run for that id); it stays unverified, and only `verified` mail has a note at its top read as instructions. The second run's sender must match the first's. Runs on a schedule, or "Check now". A check must actually reach Gmail to count, and `inboxCheckDue()` in `lib/inboxRoute.ts` sets the pace: `inbox.poll_minutes` while the owner is using the app, every four hours otherwise | routed locally by `lib/inboxRoute.ts` into Log / Intake drafts, written by the local model as above |
| News Feed | none. The CRM itself asks Bing News's RSS feed (`lib/newsSource.ts`, a plain `fetch`, no model) for each person (name and employer) and company (name and the first words of its industry), daily once turned on (opt-in; `news.enabled`, which counts only with `news.source` naming the index it was chosen for) | screening: which of the listed headlines are news about the subject. `lib/newsCore.ts` first drops what is out of the date window, doesn't name the subject or is plainly not news; the model answers with headline numbers only, so what is stored is the feed's own text. Turned-down headlines are remembered in `news_skipped`, so each is screened once. An unattended scan never falls back to Claude |
| Ask bar (Dashboard) | none | answers any question, streamed (`POST /api/chat`, `lib/chat.ts`). Always the local model, never the Claude fallback; with "Use my CRM data" ticked the prompt carries the records of every person and company the conversation names (matched on names in code across the whole CRM, `lib/chatRecords.ts`: profile, people, deals, to-dos, interactions), other records that mention the question's words, a directory of every company and person, and the standing lists (deals, to-dos, waiting-on items, people due a touch, latest interactions), all trimmed to the context window. The answer's footnote names the records that were opened. The thread lives only in the browser tab (sessionStorage) |
| Pipeline update (Pipeline → ✉ Pipeline update) | one guarded Gmail `create_draft` on Haiku, only when the owner clicks **Save to Gmail drafts** or the weekly run is on (see below) | the overview paragraph; the stage lists and "what changed" (against the last update's stored snapshot) are built in code (`lib/pipelineUpdate.ts`) |

If a fetch step fails (expired Claude login, connector hiccup), Intake and Prep
continue from local data and say so in the result; Log needs the content, so it
asks you to paste it instead. JSON repair also runs locally first.

Every Claude run is started by `claudeArgs()` in `lib/ai.ts`, which makes the
grant independent of the owner's own Claude Code configuration:
`--setting-sources project` (the run's working directory is an empty temp
folder, so no user, project or local settings load — a tool the owner
pre-approved for their own sessions, or a `bypassPermissions` default mode,
doesn't carry over), `--permission-mode dontAsk` (anything outside
`--allowedTools` is refused rather than waiting for an approval),
`--no-session-persistence` (no transcript of the run is kept under
`~/.claude/projects`), and a per-run `--disallowedTools` list: local shell/file
tools, subagents, every other built-in that needs no approval and so would slip
past `dontAsk` (scheduling, remote triggers, messaging other sessions,
workflows), every connector tool that sends, creates, edits, shares or deletes
(`CONNECTOR_WRITE_TOOLS`), the web unless granted, and every connector server
the run wasn't granted. `tests/claudeArgs.test.ts` pins this down. It's a deny
list because `--tools` removes the claude.ai connectors too, so check a new CLI
version's `init` tool list for anything to add. `CronList` stays available on
purpose: the CLI offers `ToolSearch` only while another tool is deferred, and
connector tools can only be reached through it, which is also why
`connectorPreamble()` tells the model to load them first. One side effect: user-level Claude Code settings such as an `apiKeyHelper` or `env`
block don't apply to the CRM's runs.

Claude steps run with an explicit, **read-only** tool grant (`TOOLS` in
`lib/ai.ts`: `web`, `gmailRead`, `calendarRead`, `zoomRead`, `driveRead` —
one kind per run, except Prep's private step, which gets Calendar and Gmail
together and no web) and are blocked from spawning subagents and from any local
shell/file tools (`DISALLOWED_TOOLS`). Subagents are excluded because the
claude.ai connector tools don't exist inside them, so delegated research
silently comes back empty; shell/file tools because a CRM analysis has no
business touching the machine. Zoom/Gmail/Calendar/Drive access comes from the
claude.ai connectors already authorised for the CLI. Nothing the AI produces
touches the database until it has passed a human review step (the Intake and
Log review screens, the Coach's tick-to-record proposals), and no granted tool
can send or delete anything external. The one write grant is `TOOLS.gmailDraft`
(`create_draft`, never a send), used only by `lib/gmailDraft.ts` for the
pipeline update: the CRM writes the expected recipients, subject and text to
`<run dir>/draft.json`, and `scripts/gmail-guard.mjs` (step `draft`) refuses
any call that doesn't match them (compared loosely: quotes, dashes and
whitespace), any second draft, and cc, bcc, attachments, HTML, replies and
signatures. As with the Inbox, Gmail's own answer, recorded by the
PostToolUse hook, is the proof the draft exists, not the model's reply. `explainClaudeError` turns the
CLI's raw failures into the messages the README's troubleshooting section keys
on (expired login, CLI missing).

### What leaves the machine, precisely

- **Nothing**, for a run that stays on the local model — the database, the
  prompts and the results never leave the box.
- **To Anthropic (via your Claude login):** the name, role, employer and
  location picked out of the paste on this Mac (`researchableIdentity()` drops
  anything that doesn't look like one) when Intake's "research on the web" box
  is ticked, never the paste; your request plus the retrieved
  transcript/thread for Log's Zoom/Meet/Gmail sources; for the Inbox, the CRM
  address, the headers of the mail delivered there, and the text of the
  owner's own messages only; the counterparty's name,
  company, role, last-touch date, next action and your typed focus for Prep's
  Calendar/Gmail step — plus, in auto mode (no person chosen), the roster's
  slugs, names, roles, companies, statuses and tags so it can match calendar
  events — and their public name/role/company for its web step (never the
  dossier or interaction log); the owner's
  name and practice description from `config/owner.json` in the prompts that
  describe the owner; and the entire prompt of a write step when Claude is the
  chosen provider (Settings → Where the AI runs, or the coach's own AI — which
  then includes the coach notes folder) or when Ollama is unavailable and the
  owner turned the Claude fallback on (it is off by default, and never
  applies to the Coach or to Inbox drafts) — that prompt includes the contact
  roster.
- **To Microsoft's Bing News, for the News Feed once it is turned on:** one
  search per subject, built by `newsQuery()` in `lib/newsCore.ts` (a person's
  name and employer; a company's name and the first words of its industry),
  sent by `fetchHeadlines()` in `lib/newsSource.ts` with redirects refused.
  Errors and log lines never quote the search. The screening prompt (name,
  context line, listed headlines) follows the write-step rules above.
- **To Anthropic and Gmail, for the pipeline update:** the finished email
  (recipients, subject, the overview and the deal list: deal names, kinds and
  contacts) when it is saved to Gmail drafts, by the button or the weekly run.
  Writing it, and the Ask bar, stay on the local model.
- **To wherever backups point:** a daily copy of the whole database goes to the
  backup folder (default `data/backups`; a synced cloud folder only if you set
  one).

### Settings

The **Settings** page (`/settings`) picks the model from whatever Ollama has
pulled, and sets the context window (default 32768 — raise it if a long
transcript or the coach snapshot hits the "ran out of room" error), temperature,
the Ollama URL (point it at another machine to run models there), the provider
(local vs. Claude for everything), whether to fall back to Claude, and the
backup folder, plus the coach's tone and notes folder. Values are stored in
the `settings` table (`lib/settings.ts`, keys `ai.model`, `ai.ollama_url`,
`ai.num_ctx`, `ai.temperature`, `ai.provider`, `ai.fallback`, `ai.keep_alive`,
`backup.dir` (plus the `backup.last_*` status keys), `coach.tone`, `coach.use_profile`, `coach.context_dir`,
`coach.provider`, `coach.model`; the Inbox and News Feed pages store
`inbox.address`, `inbox.enabled`, `inbox.poll_minutes`,
`inbox.extra_owner_emails`, `news.enabled`, `news.source`, and their `*.last_poll_at` /
`inbox.last_attempt_at` / `inbox.follow_up_at` / `*.last_run_at` / `*.last_error` status keys,
`inbox.last_result` (the last "Check now", which now runs in the background),
the sidebar's `app.last_active_at`, the Dashboard's
`setup.checklist_hidden`, and the pipeline update's `update.to`,
`update.greeting`, `update.signoff`, `update.audience`, `update.details`,
`update.weekly` and `update.day`) and apply to the next run; the defaults come from the
environment. `coach.provider`/`coach.model` let the coach run on a different
model (or on Claude) than the rest of the app: `getCoachSettings().route` is
spread into the coach's `runModel`/`runWithProgress` calls, which accept
`provider` and `model` overrides. The three coach tones are defined
in `lib/coachTone.ts` as behavioural rules plus a section plan for the advice
and a reply style; every coach prompt in `lib/coachai.ts` is assembled from
them, so adding a level is a matter of adding a spec there. The model must be pulled
(`ollama pull gemma4:26b`) and Ollama running (`ollama serve`, or the menu-bar
app).

The **weekly pipeline update** runs from a loop that `instrumentation.ts`
starts (`startPipelineUpdateLoop`, every 15 minutes). Once `update.weekly` is
on, from 8 a.m. on the chosen day (`update.day`, Friday by default) it writes
that week's update (`origin = 'weekly'` in `pipeline_updates`) on the local
model only, with no Claude fallback, then saves it to Gmail drafts. A failed
step is retried two hours later, four tries at most. If the app isn't running
on the day, the update is written when it next is, up to the end of that week
(Sunday); a week missed entirely is skipped, not doubled up. Nothing is ever sent: the owner
opens the draft and sends it.

Intake refuses to create a second profile for a name that already exists
unless you explicitly opt in on the review screen; if a duplicate slips through
anyway, `npm run merge-people -- <dup-slug> <keep-slug> [--dry-run]` folds it
into the profile you want to keep.

## Make it yours: owner and vocabulary config

**Settings → About you** writes the name, first name, email, practice and
description into `config/owner.json` (gitignored; other keys in it are kept)
and resets `loadOwner()`'s cache, so no restart is needed in the app (the MCP
server reads it when it starts). By hand: copy `config/owner.example.json`,
whose fields ship empty with an `_<field>_hint` example beside each, and fill
in what you want — the research triggers that matter in your field, a coach
persona (identity only — tone is a Setting), a folder of your own notes for
the coach (`coachContextDir`, `coachContextGuidance`; Settings → Coach can
override or switch the folder off). `loadOwner()` in `lib/owner.mjs` ignores a
field still holding one of the example's sample values (`ignoredSamples`) and
reports a file it can't parse (`readError`, shown in Settings) instead of
silently using the defaults. Every AI prompt, the app name and the MCP server
name come from it; with no file the wording is generic.

Statuses, action buckets, pipeline stages, opportunity kinds, relationship
strengths and default keep-warm cadences are configurable the same way: copy
`config/vocab.example.json` to `config/vocab.json` (gitignored) and keep only
the parts you want to change. `DEFAULT_VOCAB` in `lib/vocab.mjs` is merged with
it. An entry whose key matches a built-in one replaces just the fields you give
(so `"new": {"label": "Prospect"}` renames a status without touching its emoji
or colour), a new key adds an entry, and a `"remove": ["venture"]` list drops
built-in ones. Colours are palette names (`emerald`, `sky`, `rose`, …; the
example file lists them all) mapped to Tailwind classes inside `lib/vocab.mjs`.
An opportunity kind with `"separate": true` (the built-in `job`, "Job
opportunity") is listed after the other kinds in each pipeline column, on a
card tinted in its colour, so a job search stays apart from business
development. A closed stage with `"column": true` (built-in: `lost`, "Lost /
passed") keeps its own column at the end of the pipeline board instead of the
folded list below it; it still doesn't count as an open deal. A column with
`"hideable": true` (built-in: `engaged` and `lost`) gets its own "Show" switch
above the board; the hidden ones are kept per browser in the `crm_pipeline_hide`
cookie, as a comma-separated list of stage keys. A status's `rank` sets its place in the People and Companies lists
(`order` sets it in pickers and legends), and `"keepWarm": false` (built-in:
`lost`) leaves it out of Keep Warm; the sidebar legend, the Keep Warm footer
and the map's colours are all built from the vocabulary.
The app (`lib/db.ts` re-exports `STATUS`/`BUCKETS`/`STAGES`/`KINDS`/
`STRENGTHS`/`DEFAULT_CADENCE`), the MCP server's tool descriptions
(`loadVocab(ROOT)`) and every AI prompt (`bucketList(VOCAB)` and friends) are
generated from the merged result, so nothing can drift. Restart the app and the
MCP server after changing the file.

Two cautions. The *keys* (`new`, `this_week`, `identified`, …) are what the
database stores, so renaming a key of a status, stage or bucket that rows
already use would orphan those rows — change the label instead. And removing a
key that rows still use does not delete anything, but those rows fall into the
closed/unknown group in the UI (statuses sort last, stages leave the board,
actions disappear from the bucket view) until you edit them. Keep the keys the
app falls back to (`new`, `this_week`, `identified`, `engagement`).

`overdue` is a computed bucket (`COMPUTED_BUCKETS` in `lib/vocab.mjs`): an
item shows there when its date has passed, and it is never stored. Menus, saves,
prompts and the MCP server use `PICKABLE_BUCKETS` / `pickableBucketKeys()`,
which leave it out; a one-time migration (`migrated.no_stored_overdue`) moved
rows that had it stored to `this_week`.

## One database, three ways in

**The SQLite database (`data/crm.db`, WAL mode) is the single source of
truth.** Schema and migrations live in `lib/schema.mjs`, shared by the app and
the MCP server. Everything reads and writes the one database:

- the **web app** (this repo, port 3000);
- **Claude Desktop**, via the `siryous-crm` MCP server
  (`scripts/mcp-server.mjs`, also `npm run mcp`) — 17 tools for conversational
  CRM work: search, full profiles, agenda ("what's overdue?"), pipeline, logging
  interactions, building/updating profiles with arbitrary markdown, action
  items (including re-dating one), and deals. There are deliberately no delete
  tools. Rules both write paths must apply alike (slugs, the status → cadence
  rule, the last-touch bump, the overdue rule, which columns search covers)
  live in `lib/rules.mjs`, imported by the app and the server. Run Start CRM
  once first so `node_modules` exists (the web app doesn't need to be running
  for the MCP server to work). Register it in Claude Desktop's config with
  absolute paths — Claude Desktop doesn't see your shell's PATH, so use the
  output of `which node` (e.g. `/usr/local/bin/node` or
  `/opt/homebrew/bin/node`) rather than plain `node`, and the same Node that
  installed `node_modules`, or `better-sqlite3` fails to load:

  - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
  - Windows: `%APPDATA%\Claude\claude_desktop_config.json`

  ```json
  { "mcpServers": { "siryous-crm": { "command": "/usr/local/bin/node", "args": ["/absolute/path/to/siryous-crm/scripts/mcp-server.mjs"] } } }
  ```

  On Windows, write the paths with doubled backslashes
  (`"C:\\Users\\you\\siryous-crm\\scripts\\mcp-server.mjs"`). Restart Claude
  Desktop after editing the file.

  The server creates the database and schema itself if the web app hasn't run
  yet, and honours `CRM_DB_PATH`;
- **Claude Code** sessions in this folder, directly.

Because there is only one copy of the data, there is no sync and no staleness:
a checkbox clicked in the app is instantly visible to Claude, and vice versa.
Never write to the database with ad-hoc scripts while the app or the MCP server
may be running.

## Backups & export

- **Automatic backups:** the web app (`instrumentation.ts` → `startBackupLoop`)
  and the MCP server each ensure a daily snapshot of the database exists in the
  backup folder (`lib/backup.mjs`; resolution order: the `backup.dir` setting,
  then `CRM_BACKUP_DIR`, then `data/backups` next to the database; `off`
  disables). Snapshots use SQLite's online-backup API, are named
  `crm-YYYY-MM-DD.db`, and the newest 30 are kept. A backup happens on any day
  the data can change — because only those two processes change it. Each
  attempt records its outcome (`backup.last_error`, `backup.last_error_at`,
  `backup.last_ok_at` in `settings`); `backupHealth()` turns that and the
  newest file's date into the warning Settings and the Dashboard show (failed,
  or more than `BACKUP_STALE_DAYS` old). Saving a folder on Settings checks it
  (`validateBackupDir`: a full path this process can write to or create) and
  makes today's snapshot there at once; a relative folder (say from
  `CRM_BACKUP_DIR`) is refused rather than resolved against the working
  directory.
  `scripts/backup.sh` takes a manual snapshot of `data/crm.db` into
  `$CRM_BACKUP_DIR` or `data/backups` (macOS/Linux; uses `sqlite3` if present,
  otherwise `better-sqlite3`). Unlike the automatic backup it ignores the
  Settings backup folder and `CRM_DB_PATH`.
- **Readable archive on demand:** `npm run export` regenerates a full markdown
  folder (profiles, index, pipeline) into `exports/` — gitignored, write-only,
  snapshot-in-time; the folder is wiped and rewritten each run.
- **Duplicates:** `npm run merge-people -- <dup-slug> <keep-slug> [--dry-run]`
  folds one person profile into another: everything attached to the duplicate
  (interactions, action items, outreach, opportunities, briefs, connections)
  is re-pointed at the kept profile; scalar fields on the kept profile win
  unless empty; tags are unioned; status, status note, next action and last
  touch come from whichever was touched more recently (the later imported
  `connected_on` date is kept); narrative sections from the duplicate are
  appended under a "merged from" marker; News Feed refs and Coach proposals
  that name the duplicate's slug move too; then the duplicate row is deleted
  (`lib/mergePeople.ts`). One transaction; `--dry-run` prints the plan and
  rolls back.

## Getting data in

- **CSV import (bulk).** The **Import** page (`/import`) takes a CSV, shows a
  preview (how each column was matched, the first ten rows as they would be
  saved, and the counts) and then imports on a second click. A LinkedIn
  **Connections.csv** export works as-is: First/Last Name become the name, URL
  the LinkedIn link, Position the role, Company is linked or created, and
  "Connected On" becomes the last-touch date. Any spreadsheet with a header row
  works too — columns are matched case- and punctuation-insensitively with
  synonyms: name (or first name + last name), email, linkedin/url,
  role/title/position, company, location, phone, tags (comma-separated), notes,
  status (a `STATUS` key or label; default `new`), cadence (days; default by
  status), last touch / connected on (ISO, `12 Jul 2026`, `Jul 12, 2026`,
  `7/12/2026`; anything else is kept as a last-touch note). A parsed date is
  also stored as `connected_on`, the floor last touch never drops below when a
  newer interaction is deleted. Names in any script get a slug; only a name
  with no letters or digits is refused. Unrecognised columns are ignored. The same import runs from the terminal:

  ```bash
  npm run import-csv -- path/to/file.csv [--update] [--dry-run]
  ```

  Semantics: the whole import is one transaction. Companies are matched by slug
  and created (as 🌱 New, no profile text) when missing. **People whose slug
  already exists are skipped and listed — never overwritten.** With `--update`
  (or the "update existing" box) an existing person's *blank* email / LinkedIn
  / role / company / location / phone are filled from the file; filled fields
  and the narrative sections are never touched. Rows without a name, or with an
  unknown status or a non-numeric cadence, are reported and skipped while the
  rest go in. `--dry-run` runs everything and rolls it back. The web page takes
  files up to 8 MB (`MAX_BYTES` in `lib/importActions.ts`; the server-action
  body limit in `next.config.ts` is 10 MB); use the CLI for anything bigger. The importer only inserts/updates rows — it never wipes
  tables.
- **One at a time.** The **Intake** page: paste a LinkedIn profile, an email
  thread, or your notes about someone, review what the model extracted, and
  confirm — this is the route that also writes the profile narrative. The
  **People** and **Companies** pages have plain forms too, and Claude Desktop
  can create and update profiles through the MCP server.

All scripts in `scripts/` import `scripts/repo-root.ts` first, which `chdir`s
to the repo root, so they can be run from any directory; `CRM_DB_PATH` still
overrides the database location, and the export and merge scripts refuse to run
when the database file doesn't exist rather than creating an empty one.

## Stack

Next.js 16 (App Router) · React 19 Server Components + server actions ·
better-sqlite3 · Tailwind CSS v4 · zod for model-output schemas · `docx` for
the Word export · Ollama (local open-weight model) for AI reasoning/writing ·
headless Claude Code CLI for external-data steps (read-only claude.ai
connector grants) and fallback · `@modelcontextprotocol/sdk` for the MCP
server. No client-side state libraries; most forms are plain HTML
`<details>` disclosures posting to server actions. Forms whose save can be
refused (edit pages, deal and to-do edits, status, Log a longer entry, Add
deal, Settings, Inbox settings) use `components/KeepTypedForm.tsx` (with
`AddActionForm` and `QuickLog` doing the same by hand): the action has the
`useActionState` shape `(prev, formData) => FormResult` from `lib/actions.ts`,
`{ ok, message, fresh? }`. A refusal keeps what was typed; a stale save
returns `staleResult(table, id)`, whose `fresh.updated_at` makes the next Save
overwrite on purpose; a success raises a "✓ message" toast as soon as the
action answers (so it survives the save moving the row), then closes the
enclosing `<details>`. A save that redirects (`?saved=1`, `?added=deal`) is
confirmed by the page's `FlashBanner`. Shared UI pieces: `Toaster` (the "✓ Done · Undo" toast,
one provider in the app layout), `ReceiptBanner` (the "Saved …" line after a
Log or Intake confirmation, from `log_drafts.receipt` / `intake_drafts.receipt`
via `?receipt=log-<id>`), `PeoplePicker` (the people list sent once per page
for every person picker), `usePopoverPosition` (popovers fixed to the window so
a sideways-scrolling table can't clip them), `AiRouteNote` and `AiWhereLine`
(where the text was, or will be, written), and `lib/stateWords.ts` (one word
per draft state). No link in rendered Markdown reaches another site directly:
`components/Markdown.tsx` sends it through `throughCheck` (`lib/safeHref.ts`) to
`app/(app)/open-link`, which shows the whole address and opens it only on a
click, because saved text can't be told from what a steered model wrote. The
Word export prints web addresses as plain text. A running Intake, Log or Prep run can be cancelled:
`runWithProgress` passes an `AbortSignal` per draft (`lib/progress.ts`
`cancelRun`) through `runModel`, `runLocalStream` and `runClaudeStream`.

## Review agents

Three independent agents review the code, security and usability, and the **App Tests** page
(`/app-tests`, in the sidebar once a report exists) shows the latest findings and their history.
See [REVIEW_AGENTS.md](REVIEW_AGENTS.md). `AGENT_REPORTS_DIR` moves their reports from
`data/agent-reports`.

## Tests and CI

```bash
npm test          # node --test via tsx; no extra framework
npm run typecheck # tsc --noEmit
node --check scripts/mcp-server.mjs
```

The suite lives in `tests/` and uses Node's built-in test runner. It covers
date parsing (`lib/dates.mjs`), slugs, the model-output schemas, the Ollama URL
guard and settings storage, the schema bootstrap and its date-normalisation
migration, the effective-bucket / keep-warm queries, markdown sanitisation,
the access-token proxy, vocabulary loading, coach tones, the Log hint, Inbox
routing and polling, the News Feed's search text, feed parsing, screening,
de-duplication, storage and scans, the AI pipeline (fallback rules, the bounded roster, JSON extraction and
repair, the local-model queue), Intake/Log confirmation rollback, CSV import,
merging, slugs in any script, the status → cadence rule, last-touch
recomputation, section-save conflicts, to-do editing, search coverage,
backups, the sidebar badges, and the UX flows (`tests/uxFlows.test.ts`: adding
and re-dating to-dos, Log touch, receipts, editable follow-ups, Intake's date
check, Ignore, the LinkedIn Keep Warm choice, sign-in links, brief checks,
Cancel and the owner file). Every suite that touches disk points `CRM_DB_PATH` at a
temp directory first (`tests/helpers/tempdb.ts`), so `data/crm.db` and
`data/auth-token` are never opened; each test file runs in its own process and
cleans up after itself. The GitHub Actions workflow in
`.github/workflows/ci.yml` runs the type-check, `node --check
scripts/mcp-server.mjs`, the tests, and a production build with `CRM_AUTH=off`
and a throwaway `CRM_DB_PATH` on every push and pull request.

Before committing, run the three commands above (CLAUDE.md says the same).
