import { KINDS, STAGES, separateKindsLast } from "@/lib/db";
import { allCompanies, allOpportunities, allPeople, CLOSED_COLUMN_SHOWN, dealQuietDays, recentFirst } from "@/lib/queries";
import { todayLocal } from "@/lib/dates.mjs";
import { profilePath, slugParam } from "@/lib/slug";
import { createOpportunity } from "@/lib/actions";
import OpportunityCard from "@/components/OpportunityCard";
import PendingButton from "@/components/PendingButton";
import StaleNotice from "@/components/StaleNotice";
import SearchSelect from "@/components/SearchSelect";
import { CompanyOptions, PeopleOptions } from "@/components/PeoplePicker";
import KeepTypedForm from "@/components/KeepTypedForm";
import { BoardColumn, PipelineColumns, ShowColumnSwitch } from "@/components/PipelineColumns";
import { HIDE_COLUMNS_COOKIE, hiddenColumns } from "@/lib/pipelineView";
import { cookies } from "next/headers";
import { DAY_NAMES, getUpdateSettings, recentUpdates, updateStateWord } from "@/lib/pipelineUpdate";
import Link from "next/link";

export const dynamic = "force-dynamic";

export const metadata = { title: "Pipeline" };

export default async function PipelinePage({
  searchParams,
}: {
  searchParams: Promise<{ stale?: string; show?: string; person?: string; company?: string; add?: string }>;
}) {
  const sp = await searchParams;
  const opps = allOpportunities();
  const people = allPeople();
  const companies = allCompanies();
  const presetPerson = sp.person ? people.find((p) => p.slug === slugParam(sp.person!)) : undefined;
  const presetCompany = sp.company ? companies.find((c) => c.slug === slugParam(sp.company!)) : undefined;
  // Opened from a profile's "⚑ Add deal": back to that profile after adding.
  const backTo = presetPerson ? profilePath("people", presetPerson.slug) : presetCompany ? profilePath("companies", presetCompany.slug) : null;
  const today = todayLocal();
  const quiet = new Map(opps.map((o) => [o.id, dealQuietDays(o, today)]));

  // The board: the open stages, then any closed stage that keeps a column (built-in: Lost / passed).
  // Deals in the other closed stages (won, on hold) and in unknown stages are listed below it.
  const columns = Object.entries(STAGES)
    .filter(([, s]) => s.column)
    .sort((a, b) => a[1].order - b[1].order);
  // A closed column shows only its most recently changed deals; the older ones join the list below.
  type ColumnDeals = { shown: typeof opps; older: typeof opps; total: number };
  const byColumn = new Map(
    columns.map(([key, s]): [string, ColumnDeals] => {
      const all = opps.filter((o) => o.stage === key);
      if (s.open) return [key, { shown: separateKindsLast(all), older: [], total: all.length }];
      const recent = [...all].sort(recentFirst);
      return [key, { shown: separateKindsLast(recent.slice(0, CLOSED_COLUMN_SHOWN)), older: recent.slice(CLOSED_COLUMN_SHOWN), total: all.length }];
    })
  );
  const olderClosed = columns.filter(([key]) => byColumn.get(key)!.older.length);
  const foldedStages = Object.entries(STAGES).filter(([, s]) => !s.column);
  const folded = separateKindsLast([
    ...opps.filter((o) => !STAGES[o.stage]?.column),
    ...olderClosed.flatMap(([key]) => byColumn.get(key)!.older),
  ]);
  const foldedLabel =
    [...foldedStages.map(([, s]) => s.label), ...olderClosed.map(([, s]) => `Older ${s.label.toLowerCase()}`)].join(" · ") || "Other";
  const foldedIcons = [...foldedStages, ...olderClosed].map(([, s]) => s.icon).join(" ");
  const openCount = opps.filter((o) => STAGES[o.stage]?.open).length;
  // Columns with their own show/hide switch (built-in: Engaged — active, Lost / passed); kept per browser.
  const hideable = columns.filter(([, s]) => s.hideable);
  const hidden = hiddenColumns((await cookies()).get(HIDE_COLUMNS_COOKIE)?.value, hideable.map(([k]) => k));
  // The pipeline update email (Pipeline → Update): when it goes out, and where the latest one is.
  const update = getUpdateSettings();
  const lastUpdate = recentUpdates(1)[0];

  return (
    <PeopleOptions options={people.map((p) => ({ value: String(p.id), label: p.name, hint: p.company_name ?? undefined }))}>
    <CompanyOptions options={companies.map((c) => ({ value: String(c.id), label: c.name }))}>
    <PipelineColumns initialHidden={hidden}>
    <div className="space-y-6">
      {sp.stale ? <StaleNotice href="/pipeline" /> : null}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Pipeline</h1>
          <p className="mt-1 text-sm text-stone-600">
            {openCount} open {openCount === 1 ? "deal" : "deals"} · ★ = high priority · choosing a stage saves it
          </p>
          <p className="mt-1 text-xs text-stone-500">
            <Link href="/pipeline/update" className="hover:text-indigo-700 hover:underline">
              ✉ Weekly update email: {update.weekly ? `on, ${DAY_NAMES[update.day]}s` : "off"}
            </Link>
            {lastUpdate ? (
              <>
                {" · "}
                <Link href={`/pipeline/update/${lastUpdate.id}`} className="hover:text-indigo-700 hover:underline">
                  latest: <span className={updateStateWord(lastUpdate).tone}>{updateStateWord(lastUpdate).text}</span>
                </Link>
              </>
            ) : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {hideable.length > 0 ? (
            <div role="group" aria-label="Show columns" className="flex flex-wrap items-center gap-1">
              <span className="text-sm text-stone-500">Show</span>
              {hideable.map(([key, s]) => (
                <ShowColumnSwitch key={key} stage={key} label={`${s.icon} ${s.label}`} count={opps.filter((o) => o.stage === key).length} />
              ))}
            </div>
          ) : null}
          <Link
            href="/pipeline/update"
            className="rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-100"
          >
            ✉ Pipeline update
          </Link>
          <a href="/pipeline?add=1#add" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-700">
            ＋ Add deal
          </a>
        </div>
      </header>
      <details id="add" className="rounded-xl border border-dashed border-stone-300 bg-white p-4" open={!opps.length || !!presetPerson || !!presetCompany || !!sp.add}>
        <summary className="cursor-pointer text-sm font-medium text-indigo-600 select-none">
          ＋ Add a deal
        </summary>
        <KeepTypedForm action={createOpportunity} clearOnSave className="mt-3 grid gap-3 sm:grid-cols-2">
          {backTo ? <input type="hidden" name="back" value={backTo} /> : null}
          <label className="text-xs font-medium text-stone-600 sm:col-span-2">
            Name *
            <input name="name" required placeholder="e.g. Acme — AI strategy engagement" className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs font-medium text-stone-600">
            Kind
            <select name="kind" className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm">
              {Object.entries(KINDS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-stone-600">
            Stage
            <select name="stage" className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm">
              {Object.entries(STAGES).map(([k, s]) => (
                <option key={k} value={k}>{s.icon} {s.label}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-medium text-stone-600">
            Person
            <SearchSelect name="person_id" defaultValue={presetPerson?.id} options={people.map((p) => ({ value: String(p.id), label: p.name, hint: p.company_name }))} className="mt-1 rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs font-medium text-stone-600">
            Company
            <SearchSelect name="company_id" defaultValue={presetCompany?.id ?? presetPerson?.company_id} options={companies.map((c) => ({ value: String(c.id), label: c.name }))} className="mt-1 rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs font-medium text-stone-600">
            Value / economics
            <input name="value_note" placeholder="retainer, % fee, project fee…" className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm" />
          </label>
          <label className="text-xs font-medium text-stone-600">
            Priority
            <select name="priority" defaultValue={2} className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm">
              <option value={1}>★ High</option>
              <option value={2}>Normal</option>
              <option value={3}>Low</option>
            </select>
          </label>
          <label className="text-xs font-medium text-stone-600 sm:col-span-2">
            Next step
            <input name="next_step" className="mt-1 w-full rounded-lg border border-stone-300 px-2 py-1.5 text-sm" />
          </label>
          <div className="sm:col-span-2">
            <PendingButton label="Add to pipeline" pendingLabel="Adding…" className={"rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700"} />
          </div>
        </KeepTypedForm>
      </details>

      <div className="full-bleed -mx-4 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 sm:-mx-2 sm:snap-none sm:px-2">
        {columns.map(([key, s]) => {
          const { shown: items, older, total } = byColumn.get(key)!;
          return (
            <BoardColumn
              key={key}
              stage={key}
              className={`w-72 max-w-[85vw] shrink-0 snap-start rounded-xl border border-stone-200 border-t-4 md:w-auto md:min-w-60 md:max-w-none md:flex-1 ${s.open ? "bg-stone-100/60" : "bg-stone-50"} ${s.color}`}
            >
              <header className="px-3 py-2.5">
                <h2 className="text-xs font-semibold uppercase tracking-wide text-stone-600">
                  {s.icon} {s.label}
                  <span className="ml-1.5 text-stone-500">{total}</span>
                </h2>
              </header>
              <div className="space-y-2 px-2 pb-2">
                {items.map((o) => (
                  <OpportunityCard key={o.id} o={o} quiet={quiet.get(o.id) ?? null} />
                ))}
                {!items.length && <p className="px-2 pb-2 text-xs italic text-stone-500">Empty</p>}
                {older.length ? (
                  <Link href="/pipeline?show=closed#closed" className="block px-2 pb-1 text-xs font-medium text-indigo-700 hover:underline">
                    ＋ {older.length} older {older.length === 1 ? "deal" : "deals"} — in the closed list below
                  </Link>
                ) : null}
              </div>
            </BoardColumn>
          );
        })}
      </div>

      {folded.length > 0 && (
        <details id="closed" className="scroll-mt-4 rounded-xl border border-stone-200 bg-white" open={sp.show === "closed" || undefined}>
          <summary className="cursor-pointer px-5 py-3 text-sm font-semibold text-stone-600 select-none">
            {foldedIcons} {foldedLabel} ({folded.length})
          </summary>
          <div className="grid gap-2 p-4 sm:grid-cols-2 lg:grid-cols-3">
            {folded.map((o) => (
              <OpportunityCard key={o.id} o={o} />
            ))}
          </div>
        </details>
      )}

    </div>
    </PipelineColumns>
    </CompanyOptions>
    </PeopleOptions>
  );
}
