import Link from "next/link";
import { getAiSettings, getCoachSettings, getSetting } from "@/lib/settings";
import { coachToneChoices } from "@/lib/coachTone";
import { getAiStatus, isCloudChoice } from "@/lib/aiStatus";
import { canWrite } from "@/lib/llm";
import { getDb } from "@/lib/db";
import { backupHealth } from "@/lib/backup.mjs";
import { loadOwner } from "@/lib/owner.mjs";
import { AUTH_COOKIE, authEnabled, listSessions, sessionFor, SESSION_DAYS, SESSION_MAX_DAYS } from "@/lib/auth.mjs";
import { cookies } from "next/headers";
import SignInLink from "@/components/SignInLink";
import { signOutOtherBrowsers } from "@/lib/settingsActions";
import { saveAiSettings, saveOwnerProfile } from "@/lib/settingsActions";
import { getInboxSettings } from "@/lib/inbox";
import KeepTypedForm from "@/components/KeepTypedForm";
import PendingButton from "@/components/PendingButton";
import FlashBanner from "@/components/FlashBanner";
import AiStatusBanner, { OLLAMA_SITE } from "@/components/AiStatusBanner";

export const dynamic = "force-dynamic";

export const metadata = { title: "Settings" };

const input = "mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm";
const label = "block text-xs font-medium text-stone-600";
const h2 = "text-sm font-semibold uppercase tracking-wide text-stone-500";
const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ saved?: string; error?: string; signedout?: string }>;
}) {
  const { saved, error, signedout } = await searchParams;
  const thisSession = sessionFor((await cookies()).get(AUTH_COOKIE)?.value);
  const sessions = authEnabled() ? listSessions() : [];
  const when = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const s = getAiSettings();
  const ai = await getAiStatus();
  const models = ai.model.available;
  // What the pickers offer: models that can write (an embedding-only one can't), plus whichever is chosen now.
  const sameTag = (name: string, tag: string | null | undefined) => Boolean(tag) && (name === tag || name === `${tag}:latest`);
  const choices = (current: string | null | undefined) => models.filter((m) => canWrite(m) || sameTag(m.name, current));
  const modelListed = ai.model.ok;
  const backup = backupHealth(getDb());
  const owner = loadOwner();
  const backupSetting = getSetting("backup.dir") ?? "";
  const coach = getCoachSettings();
  const tones = coachToneChoices();
  // The coach's AI choice as one select value: "default" | "claude" | "local:<model>".
  const coachAiValue = coach.provider === "claude" ? "claude" : coach.provider === "local" && coach.model ? `local:${coach.model}` : "default";
  const coachModelListed = !coach.model || models.some((m) => m.name === coach.model || m.name === `${coach.model}:latest`);
  // Ollama's cloud models run on its servers: never listed as a choice, and named as such when one is set.
  const coachModelCloud = Boolean(coach.model && isCloudChoice(coach.model, ai.model.cloud));
  const cloudNote = ai.model.cloud.length
    ? ` Ollama's cloud models (${ai.model.cloud.join(", ")}) aren't listed: they run on Ollama's servers, not on this Mac.`
    : "";
  const isMac = process.platform === "darwin";
  const inboxAddress = getInboxSettings().address;

  return (
    <div className="max-w-3xl space-y-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight">⚙ Settings</h1>
        <p className="mt-1 text-sm text-stone-600">
          Who you are, where the AI runs and which model does the thinking for Intake, Log, Prep and Coach, and where
          backups go. Changes apply as soon as you save — no restart needed.
        </p>
      </header>

      {saved ? (
        <FlashBanner cleanHref="/settings" className="rounded-lg border border-green-200 bg-green-50 px-4 py-2 text-sm text-green-800">
          Saved.
        </FlashBanner>
      ) : null}
      {error ? (
        <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-2 text-sm text-red-800">
          {error}
        </p>
      ) : null}

      <section id="access" className="scroll-mt-4 rounded-xl border border-stone-200 bg-white p-5">
        <h2 className={h2}>Access</h2>
        {authEnabled() ? (
          <div className="mt-2 space-y-3 text-sm text-stone-700">
            <p>
              This browser is signed in, and stays signed in while you use it ({SESSION_DAYS} days after your last visit, and{" "}
              {SESSION_MAX_DAYS} days at most). To sign in another browser on this Mac, make a link and open it there:
            </p>
            <SignInLink />
            {signedout ? (
              <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-xs text-green-800">
                Every other browser is signed out. This one stays signed in.
              </p>
            ) : null}
            {sessions.length ? (
              <div>
                <p className="text-xs font-medium text-stone-600">
                  Signed in now: {sessions.length} {sessions.length === 1 ? "browser" : "browsers"}
                </p>
                <ul className="mt-1 space-y-0.5 text-xs text-stone-600">
                  {sessions.map((s) => (
                    <li key={s.id}>
                      {s.id === thisSession ? <b className="text-stone-800">This browser</b> : "Another browser"} · signed in {when(s.created)} ·{" "}
                      {/* At the cap, using it no longer moves the date: say so rather than promise it would. */}
                      {s.expires >= s.created + (SESSION_MAX_DAYS - 1) * 86_400_000
                        ? `signed out on ${when(s.expires)}, ${SESSION_MAX_DAYS} days after signing in`
                        : `signed out by ${when(s.expires)} unless used before then`}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <form action={signOutOtherBrowsers} className="flex flex-wrap items-center gap-2">
              <button className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-700 hover:border-red-300 hover:text-red-700">
                Sign out other browsers
              </button>
              <span className="text-xs text-stone-500">Ends every sign-in except this one.</span>
            </form>
            <p className="text-xs text-stone-500">
              The sign-in token itself is in the file <code>data/auth-token</code> in the CRM folder; the sign-in page also accepts
              it. To replace it, delete that file and restart the CRM: every browser is then signed out.
            </p>
            <p className="rounded-lg bg-stone-50 px-3 py-2 text-xs text-stone-700">
              <b>On your phone?</b> This link only works in browsers on this Mac — the CRM runs here, not on the internet. From your
              phone, email {inboxAddress ? <code>{inboxAddress}</code> : <>your CRM address (<Link href="/inbox" className="underline">set it up on the Inbox page</Link>)</>}{" "}
              instead, e.g. <i>&ldquo;#log Called Sam. Next step: proposal Friday.&rdquo;</i> It waits in the Inbox for review here.
            </p>
          </div>
        ) : (
          <p className="mt-2 text-sm text-amber-800">
            Sign-in is turned off, so anything running on this computer can open the CRM. (developers: <code>CRM_AUTH=off</code>)
          </p>
        )}
      </section>

      <section id="about" className="scroll-mt-4 rounded-xl border border-stone-200 bg-white p-5">
        <h2 className={h2}>About you</h2>
        <p className="mt-1 text-sm text-stone-600">
          The AI writes in your name and for your practice. Blank fields use generic wording.
        </p>
        {owner.readError ? (
          <p role="alert" className="mt-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            <code>config/owner.json</code> couldn&apos;t be read ({owner.readError}), so the CRM is using generic defaults. Fix or remove the
            file, then reload this page.
          </p>
        ) : null}
        {owner.ignoredSamples.length ? (
          <p className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
            Some fields in <code>config/owner.json</code> still hold the example&apos;s sample text, so they&apos;re ignored:{" "}
            {owner.ignoredSamples.join(", ")}.
          </p>
        ) : null}
        <KeepTypedForm action={saveOwnerProfile} className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={label}>
            Your name
            <input name="ownerName" defaultValue={owner.configured ? owner.ownerName : ""} placeholder="e.g. Sam Lee" className={input} />
          </label>
          <label className={label}>
            First name the AI uses
            <input
              name="ownerFirstName"
              defaultValue={owner.configured && owner.ownerFirstName !== owner.ownerName.split(/\s+/)[0] ? owner.ownerFirstName : ""}
              placeholder="Blank = the first word of your name"
              className={input}
            />
          </label>
          <label className={label}>
            Your email
            <input name="ownerEmail" type="email" defaultValue={owner.ownerEmail} placeholder="you@example.com" className={input} />
            <span className="mt-1 block font-normal text-stone-500">Mail from it is accepted at the Inbox and never mistaken for a contact.</span>
          </label>
          <label className={label}>
            Your practice
            <input name="practiceName" defaultValue={owner.practiceName === "the practice" ? "" : owner.practiceName} placeholder="e.g. Lee Advisory" className={input} />
          </label>
          <label className={`${label} sm:col-span-2`}>
            What you do
            <input
              name="practiceDescription"
              defaultValue={owner.practiceDescription === "independent advisory practice" ? "" : owner.practiceDescription}
              placeholder="e.g. independent consulting practice focused on go-to-market for SaaS companies"
              className={input}
            />
          </label>
          <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
            <PendingButton
              label="Save"
              pendingLabel="Saving…"
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
            />
            <span className="text-xs text-stone-500">
              Now set: {owner.configured ? `${owner.ownerName}` : "no name"} · {owner.practiceName === "the practice" ? "no practice" : owner.practiceName} · coach
              persona {owner.coachPersona ? "set" : "not set (the default coach)"}. Saved in <code>config/owner.json</code>; Claude Desktop&apos;s CRM tools pick
              it up next time they start.
            </span>
          </div>
        </KeepTypedForm>
      </section>

      <section id="ai" className="scroll-mt-4 rounded-xl border border-stone-200 bg-white p-5">
        <h2 className={h2}>AI on this Mac</h2>
        {!ai.ollama.ok ? (
          <div className="mt-2 space-y-2 text-sm text-red-700">
            <p>
              <span className="font-semibold">Ollama isn&apos;t running</span>
              {isMac
                ? " — open it from your Applications folder (look for the llama in the menu bar), then reload this page."
                : " — start it, then reload this page."}{" "}
              {ai.provider === "local"
                ? ai.fallbackToClaude && ai.claude.ok
                  ? "Until then, runs use Claude instead (and send their text to Anthropic)."
                  : ai.fallbackToClaude
                    ? "Until then the AI features won't run — and Claude isn't installed, so it can't fill in."
                    : "Until then the AI features won't run."
                : null}
            </p>
            {ai.ollama.installedHint === "not-installed" ? (
              <p>
                <a href={OLLAMA_SITE} target="_blank" rel="noreferrer" className="font-medium underline">
                  Get Ollama (ollama.com)
                </a>{" "}
                — it&apos;s free.
              </p>
            ) : null}
            <p className="text-xs text-stone-500">Detail: {ai.ollama.reason}</p>
          </div>
        ) : (
          <>
            <p className="mt-2 text-sm text-stone-700">
              <span className="font-semibold text-green-700">Running</span> · {models.length} model{models.length === 1 ? "" : "s"}{" "}
              downloaded · in use: <span className={modelListed ? "font-semibold text-green-700" : "font-semibold text-red-700"}>{s.model}</span>
            </p>
            {/* The same advice as the AI pages: which model suits this Mac, the command to copy, Check again. */}
            {modelListed ? null : <AiStatusBanner className="mt-2" route={{ provider: "local", model: s.model }} onSettings />}
          </>
        )}
      </section>

      <KeepTypedForm action={saveAiSettings} className="space-y-5">
        <section className="rounded-xl border border-stone-200 bg-white p-5 space-y-4">
          <h2 className={h2}>AI model</h2>

          <label className={label}>
            AI model
            <select
              name="model"
              defaultValue={modelListed ? (models.find((m) => m.name === s.model || m.name === `${s.model}:latest`)?.name ?? s.model) : s.model}
              className={input}
            >
              {modelListed ? null : (
                <option value={s.model}>
                  {s.model} (current —{" "}
                  {ai.model.isCloud ? "runs on Ollama's servers, so it isn't used" : ai.ollama.ok ? "not downloaded yet" : "can't check while Ollama is off"})
                </option>
              )}
              {choices(s.model).map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name}
                  {m.parameter_size ? ` · ${m.parameter_size} parameters` : ""}
                  {m.size ? ` · ${gb(m.size)} on disk` : ""}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs text-stone-500">
              {ai.ollama.ok
                ? `Only models downloaded to this Mac that can write are listed (not embedding models, which only index text). Smaller models are faster and need less memory; larger ones write better.${cloudNote}`
                : "The list appears once Ollama is running. You can type a model name under Advanced instead."}
            </span>
          </label>

          <label className={label}>
            How much text the AI can read at once
            <input name="num_ctx" type="number" min={2048} step={1024} defaultValue={s.numCtx} className={input} />
            <span className="mt-1 block text-xs text-stone-500">
              Larger uses more memory. Raise this if you see &lsquo;too much text&rsquo;. 32768 suits a 26B model on a 32–36 GB Mac.
            </span>
          </label>

          <details className="rounded-lg border border-stone-200 bg-stone-50 p-3">
            <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-stone-500">Advanced</summary>
            <div className="mt-3 space-y-4">
              <label className={label}>
                Or type a model tag (overrides the dropdown)
                <input name="model_custom" placeholder="e.g. qwen3:32b — must be downloaded before use" className={input} />
              </label>
              <label className={label}>
                Temperature
                <input name="temperature" type="number" min={0} max={2} step={0.1} defaultValue={s.temperature} className={input} />
                <span className="mt-1 block text-xs text-stone-500">Lower = more literal and better JSON. 0.2–0.4 recommended.</span>
              </label>
              <label className={label}>
                Ollama URL
                <input name="ollama_url" defaultValue={s.ollamaUrl} className={input} />
                <span className="mt-1 block text-xs text-stone-500">
                  Local or private-network addresses only (e.g. http://mini.local:11434 for another machine on your network).
                </span>
              </label>
            </div>
          </details>
        </section>

        <section className="rounded-xl border border-stone-200 bg-white p-5 space-y-3">
          <h2 className={h2}>Where the AI runs</h2>
          <label className="flex items-start gap-2 text-sm">
            <input type="radio" name="provider" value="local" defaultChecked={s.provider === "local"} className="mt-1" />
            <span>
              <span className="font-medium">On this Mac (private)</span>
              <span className="block text-xs text-stone-500">
                Your contacts and notes stay on this machine (unless you tick the Claude fallback below). Claude is used only for steps that need Gmail,
                Calendar, Zoom, Drive or the web, and those are given only what that step needs.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input type="radio" name="provider" value="claude" defaultChecked={s.provider === "claude"} className="mt-1" />
            <span>
              <span className="font-medium">Claude</span> (sends your data to Anthropic; needs a subscription)
              <span className="block text-xs text-stone-500">
                {ai.claude.ok
                  ? "Claude is set up on this Mac."
                  : "Claude isn't set up on this Mac, so this option won't work until it is — see “If you use Claude” in the README."}
              </span>
            </span>
          </label>
          <label className="mt-2 flex items-start gap-2 text-sm">
            <input type="checkbox" name="fallback" value="1" defaultChecked={s.fallbackToClaude} className="mt-1" />
            <span>
              If the AI on this Mac isn&apos;t available, use Claude instead (sends the whole request, including contacts and notes, to Anthropic;
              never for the Coach or for drafts made from Inbox emails, and the AI pages warn first)
              {ai.claude.ok ? null : (
                <span className="block text-xs text-amber-800">Claude isn&apos;t set up on this Mac, so this has no effect right now.</span>
              )}
            </span>
          </label>
        </section>

        <section className="rounded-xl border border-stone-200 bg-white p-5 space-y-4">
          <h2 className={h2}>Coach</h2>
          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-stone-600">How hard the coach pushes</legend>
            {tones.map((t) => (
              <label key={t.key} className="flex items-start gap-2.5 rounded-lg border border-stone-200 p-3 text-sm has-[:checked]:border-indigo-300 has-[:checked]:bg-indigo-50/50">
                <input type="radio" name="coach_tone" value={t.key} defaultChecked={coach.tone === t.key} className="mt-1" />
                <span>
                  <span className="font-medium">{t.label}</span>
                  <span className="block text-xs text-stone-500">{t.blurb}</span>
                  <span className="mt-1 block text-xs italic text-stone-500">{t.sample}</span>
                </span>
              </label>
            ))}
            <p className="text-xs text-stone-500">Applies to the next reply — you can change it mid-session.</p>
          </fieldset>

          <label className={label}>
            Which AI the coach uses
            <select name="coach_ai" defaultValue={coachAiValue} className={input}>
              <option value="default">
                Same as everything else (currently {s.provider === "claude" ? "Claude" : `${s.model} on this Mac`})
              </option>
              {coach.provider === "local" && coach.model && !coachModelListed ? (
                <option value={`local:${coach.model}`}>
                  {coach.model} {coachModelCloud ? "(runs on Ollama's servers, so it isn't used)" : "on this Mac (not downloaded yet)"}
                </option>
              ) : null}
              {choices(coach.model).map((m) => (
                <option key={m.name} value={`local:${m.name}`}>
                  {m.name} on this Mac{m.parameter_size ? ` · ${m.parameter_size}` : ""}
                </option>
              ))}
              <option value="claude">Claude — sends your whole CRM and your notes to Anthropic each turn</option>
            </select>
            <span className="mt-1 block text-xs text-stone-500">
              The coach reads your entire book of business and writes at length, so it is the one feature where a bigger model (or
              Claude) earns its keep while Intake and Log stay on something faster.
              {coach.provider === "local" && coach.model && !coachModelListed ? (
                <span className="block text-red-700">
                  {coachModelCloud ? (
                    <>
                      {coach.model} runs on Ollama&apos;s servers, not on this Mac, so the coach won&apos;t use it — pick a model downloaded to this
                      Mac.
                    </>
                  ) : (
                    <>
                      {coach.model} hasn&apos;t been downloaded — the coach will fail until you pick a downloaded model or run{" "}
                      <code>ollama pull {coach.model}</code>.
                    </>
                  )}
                </span>
              ) : null}
              {coach.provider === "claude" && !ai.claude.ok ? (
                <span className="block text-amber-800">Claude isn&apos;t set up on this Mac, so the coach won&apos;t run until it is.</span>
              ) : null}
            </span>
          </label>

          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="coach_use_profile" value="1" defaultChecked={coach.useProfile} className="mt-1" />
            <span>
              Let the coach read my own notes
              <span className="block text-xs text-stone-500">
                A folder of your notes on your strengths, pitfalls and goals (Markdown, text or Word files). The coach holds you to
                what is in them. Read on this Mac; they go to Anthropic only if you choose Claude for the coach above.
              </span>
            </span>
          </label>
          <label className={label}>
            Notes folder
            <input
              name="coach_context_dir"
              defaultValue={coach.contextDirSetting}
              placeholder={coach.ownerContextDir ? `Leave blank to use ${coach.ownerContextDir} (from config/owner.json)` : "e.g. ~/Documents/coach-notes"}
              className={input}
            />
            <span className="mt-1 block text-xs text-stone-500">
              {coach.useProfile && coach.contextDir ? (
                <>In use: <code>{coach.contextDir}</code></>
              ) : coach.useProfile ? (
                "No folder set — the coach works from your CRM data alone."
              ) : (
                "Off — the coach works from your CRM data alone."
              )}
            </span>
          </label>
        </section>

        <section id="backups" className="scroll-mt-4 rounded-xl border border-stone-200 bg-white p-5 space-y-3">
          <h2 className={h2}>Backups</h2>
          <p className="text-sm text-stone-600">
            {backup.dir ? (
              <>
                A copy of your CRM is saved once a day to <code>{backup.dir}</code>
                {backup.file ? <> — newest: <code>{backup.file}</code></> : <> — none yet</>}. The newest 30 are kept.
              </>
            ) : (
              "Automatic backups are off."
            )}
          </p>
          {backup.warning ? (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
              {backup.warning} Check the folder below, then save to try again.
            </p>
          ) : null}
          <label className={label}>
            Backup folder
            <input
              name="backup_dir"
              defaultValue={backupSetting}
              placeholder="Leave blank to keep backups inside the CRM folder; type off to disable"
              className={input}
            />
            <span className="mt-1 block text-xs text-stone-500">
              Point this at a synced folder (Google Drive, iCloud, Dropbox) if you want off-machine copies — the whole CRM goes there unencrypted, so
              that is your call. <code>~/</code> is understood.
            </span>
          </label>
        </section>

        <div className="flex items-center gap-3">
          <button type="submit" className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-60">
            Save settings
          </button>
        </div>
      </KeepTypedForm>

      <p className="text-xs text-stone-500">
        Back to <Link href="/" className="underline">Dashboard</Link>.
      </p>
    </div>
  );
}
