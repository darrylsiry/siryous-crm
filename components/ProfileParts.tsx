import Link from "next/link";
import { BUCKETS, PICKABLE_BUCKETS, getDb } from "@/lib/db";
import { backupDir } from "@/lib/backup.mjs";
import type { ActionItemJoined } from "@/lib/types";
import { ActionRow } from "@/components/ActionList";
import AddTodoButton from "@/components/AddTodoButton";
import QuickLog from "@/components/QuickLog";
import { profilePath } from "@/lib/slug";
import DeleteRecord from "@/components/DeleteRecord";
import { deleteSummary, keptLines, removedLines, type RecordKind } from "@/lib/deleteRecords";
import { deleteCompany, deletePerson } from "@/lib/actions";

const BTN =
  "inline-flex items-center gap-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm font-medium text-stone-700 hover:border-indigo-400 hover:text-indigo-700";

/** A phone number as a tel: link target (digits and a leading +). */
function telHref(phone: string): string | null {
  const digits = phone.replace(/[^\d+]/g, "");
  return digits.replace(/\D/g, "").length >= 6 ? `tel:${digits}` : null;
}

/** The first email address in a field that may hold several or some text. */
function mailHref(email: string): string | null {
  const m = email.match(/[^\s<>(),;]+@[^\s<>(),;]+\.[^\s<>(),;]+/);
  return m ? `mailto:${m[0]}` : null;
}

/**
 * The action bar under a profile's header: everything the owner comes to a
 * profile to do, without scrolling. Call and Email appear when the snapshot
 * has a number or address; Edit opens the profile's edit page.
 */
export function ProfileActions({
  person,
  company,
  children,
}: {
  person?: { id: number; slug: string; name: string; company_id: number | null; email: string | null; phone: string | null };
  company?: { id: number; slug: string; name: string; website: string | null };
  /** Set apart at the end of the bar: the Delete button. */
  children?: React.ReactNode;
}) {
  const buckets = Object.entries(PICKABLE_BUCKETS).map(([key, b]) => ({ key, label: b.label, icon: b.icon }));
  const tel = person?.phone ? telHref(person.phone) : null;
  const mail = person?.email ? mailHref(person.email) : null;
  const dealHref = person ? `/pipeline?person=${encodeURIComponent(person.slug)}#add` : `/pipeline?company=${encodeURIComponent(company!.slug)}#add`;
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      <QuickLog
        personId={person?.id}
        companyId={person ? person.company_id : company?.id}
        name={person?.name ?? company!.name}
        align="left"
        buttonClassName="inline-flex items-center gap-1 rounded-lg border border-indigo-600 bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-indigo-700"
      />
      {person ? (
        <Link href={`/prep?person=${encodeURIComponent(person.slug)}`} className={BTN}>
          🗓 Prep
        </Link>
      ) : null}
      <AddTodoButton buckets={buckets} personId={person?.id} companyId={person ? undefined : company?.id} className={BTN} />
      <Link href={dealHref} className={BTN}>
        ⚑ Add deal
      </Link>
      {tel ? (
        <a href={tel} className={BTN}>
          📞 Call
        </a>
      ) : null}
      {mail ? (
        <a href={mail} className={BTN}>
          ✉ Email
        </a>
      ) : null}
      <Link href={`${person ? profilePath("people", person.slug) : profilePath("companies", company!.slug)}/edit`} className={BTN}>
        ✎ Edit
      </Link>
      {children ? <div className="ml-auto">{children}</div> : null}
    </div>
  );
}

/** "Open with Sam — 3": what the owner has promised this person or company, at the top of the profile. */
export function OpenTodos({ name, items }: { name: string; items: ActionItemJoined[] }) {
  if (!items.length) return null;
  return (
    <section className="rounded-xl border border-amber-200 bg-white">
      <h2 className="border-b border-amber-100 px-5 py-2.5 text-sm font-semibold text-stone-800">
        ☑ Open with {name} — {items.length}
      </h2>
      <ul className="divide-y divide-stone-100 px-5 py-1">
        {items.map((a) => (
          <ActionRow key={a.id} item={a} />
        ))}
      </ul>
    </section>
  );
}

/**
 * The delete confirmation's last line, after "This can't be undone.": where
 * the backups really are, or that there are none.
 */
export function RestoreNote() {
  const dir = backupDir(getDb());
  if (!dir) {
    return (
      <>
        And <strong>backups are off</strong> (
        <Link href="/settings#backups" className="font-medium text-indigo-700 hover:underline">
          Settings
        </Link>
        ), so it can&apos;t be recovered.
      </>
    );
  }
  return (
    <>
      The only way back is the daily backup in
      <code className="mx-1 break-all rounded bg-white/70 px-1 py-0.5 text-xs">{dir}</code>
      from before the delete. Backups are kept for 30 days (
      <Link href="/settings#backups" className="font-medium text-indigo-700 hover:underline">
        backup status
      </Link>
      ).
    </>
  );
}

/** "🗑 Delete…" for a person or company, with its confirmation step counted from the database now. */
export function DeleteButton({ kind, id, triggerClassName }: { kind: RecordKind; id: number; triggerClassName?: string }) {
  const s = deleteSummary(getDb(), kind, id);
  if (!s) return null;
  return (
    <DeleteRecord
      action={(kind === "person" ? deletePerson : deleteCompany).bind(null, id)}
      name={s.name}
      kind={kind}
      removed={removedLines(s)}
      kept={keptLines(s)}
      deals={s.kept.deals}
      restore={<RestoreNote />}
      triggerClassName={triggerClassName}
    />
  );
}
