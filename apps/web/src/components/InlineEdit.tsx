import { Check, Pencil, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

type InlineEditProps<T> = {
  label: string;
  value: T;
  // Rejecting keeps the editor open with the message shown under it.
  onSave: (draft: T) => Promise<unknown>;
  children: (draft: T, setDraft: (draft: T) => void) => ReactNode;
  display: ReactNode;
  defaultOpen?: boolean;
  // Saves even when nothing was changed, for a default that still has to be confirmed.
  saveUnchanged?: boolean;
  onClose?: (() => void) | undefined;
};

// Reads as plain text until it is clicked, then swaps to inputs with a check and
// a cross. Enter saves and Escape cancels.
export function InlineEdit<T>({ label, value, onSave, children, display, defaultOpen = false, saveUnchanged = false, onClose }: InlineEditProps<T>) {
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (open) form.current?.querySelector<HTMLElement>("input, [aria-pressed=true]")?.focus();
    else if (returnFocus.current) trigger.current?.focus();
    returnFocus.current = open;
  }, [open]);

  const start = () => { setDraft(value); setError(""); setOpen(true); };
  const close = () => { setOpen(false); onClose?.(); };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (!saveUnchanged && JSON.stringify(draft) === JSON.stringify(value)) { close(); return; }
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      close();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Unable to save");
    } finally {
      setSaving(false);
    }
  };

  if (!open) return <button ref={trigger} type="button" className="inline-edit-display" aria-label={`Edit ${label}`} title={`Edit ${label}`} onClick={start}>
    <span className="inline-edit-value">{display}</span><Pencil size={13} aria-hidden="true" />
  </button>;
  return <form ref={form} className="inline-edit-form" aria-label={label} onSubmit={(event) => void submit(event)} onKeyDown={(event) => { if (event.key === "Escape" && !saving) { event.stopPropagation(); close(); } }}>
    <div className="inline-edit-row">
      <fieldset disabled={saving}>{children(draft, setDraft)}</fieldset>
      <div className="inline-edit-actions">
        <button className="icon-button inline-edit-save" type="submit" disabled={saving} title="Save (Enter)" aria-label={`Save ${label}`}><Check size={16} /></button>
        <button className="icon-button" type="button" disabled={saving} title="Cancel (Esc)" aria-label={`Cancel editing ${label}`} onClick={close}><X size={16} /></button>
      </div>
    </div>
    {error && <div className="form-error" role="alert">{error}</div>}
  </form>;
}

export function InlineField({ label, help, children }: { label: string; help?: ReactNode; children: ReactNode }) {
  return <div className="inline-field"><span className="field-label">{label} {help}</span>{children}</div>;
}
