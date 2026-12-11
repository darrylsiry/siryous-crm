"use client";

import { useFormStatus } from "react-dom";

/**
 * Submit button for destructive form actions: asks for confirmation first and
 * disables itself while the action runs. Use inside a <form action={…}>; give it
 * `formAction` when it sits beside the form's main button (a draft's Discard).
 */
export default function ConfirmButton({
  label,
  confirm: message,
  className,
  ariaLabel,
  formAction,
  formNoValidate,
}: {
  label: string;
  confirm: string;
  className?: string;
  /** Spoken name for a glyph-only button ("×"). */
  ariaLabel?: string;
  /** The action this button runs instead of the form's own. */
  formAction?: (formData: FormData) => void | Promise<void>;
  /** Skip the form's required-field checks (a Discard needs none). */
  formNoValidate?: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      formAction={formAction}
      formNoValidate={formNoValidate}
      disabled={pending}
      aria-label={ariaLabel}
      title={ariaLabel}
      onClick={(e) => {
        if (!window.confirm(message)) e.preventDefault();
      }}
      className={className ?? "rounded-lg border border-red-200 bg-white px-3.5 py-2 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-60"}
    >
      {/* Beside a main button, the pending form may be that button's: keep the label, just disabled. */}
      {pending && !formAction ? "…" : label}
    </button>
  );
}
