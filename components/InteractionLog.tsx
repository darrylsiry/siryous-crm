import type { Interaction } from "@/lib/types";
import { deleteInteraction } from "@/lib/actions";
import ConfirmButton from "./ConfirmButton";
import InteractionEdit from "./InteractionEdit";
import Markdown from "./Markdown";
import { shortDate, todayLocal } from "@/lib/dates.mjs";

export default function InteractionLog({
  interactions,
}: {
  interactions: (Interaction & { person_name?: string | null; person_slug?: string | null })[];
}) {
  if (!interactions.length) {
    return <p className="text-sm italic text-stone-500">No interactions logged yet.</p>;
  }
  const today = todayLocal();
  return (
    <ol className="relative space-y-4 border-l border-stone-200 pl-5">
      {interactions.map((i) => {
        const label = shortDate(i.date) || i.date;
        return (
          <li key={i.id} className="relative">
            <span className="absolute -left-[1.62rem] top-1.5 h-2.5 w-2.5 rounded-full bg-indigo-300 ring-4 ring-white" />
            <InteractionEdit
              id={i.id}
              date={i.date}
              channel={i.channel}
              summary={i.summary}
              label={label}
              today={today}
              meta={
                <>
                  <span className="font-semibold text-stone-900" title={i.date}>
                    {label}
                  </span>
                  {i.channel ? <span className="text-stone-500">— {i.channel}</span> : null}
                  {i.person_name ? <span className="text-xs text-stone-500">(w/ {i.person_name})</span> : null}
                </>
              }
              remove={
                <form action={deleteInteraction.bind(null, i.id)}>
                  <ConfirmButton
                    label="×"
                    ariaLabel={`Delete the ${label} interaction`}
                    confirm={`Delete the ${label} interaction? This can't be undone.`}
                    className="-m-2 rounded px-3 py-2 text-base leading-none text-stone-500 hover:bg-red-50 hover:text-red-600 disabled:opacity-60 sm:m-0 sm:px-1.5 sm:py-0"
                  />
                </form>
              }
            >
              <div className="mt-0.5">
                <Markdown>{i.summary}</Markdown>
              </div>
            </InteractionEdit>
          </li>
        );
      })}
    </ol>
  );
}
