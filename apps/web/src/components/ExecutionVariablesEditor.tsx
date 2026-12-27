import { Check, Lock, LockOpen, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { TUNNEL_BUILT_IN_VARIABLES, type ArgumentBindings, type ExecutionVariables, type ScriptArgument, type VariableSet } from "../types";
import { useCurrentUser } from "./CurrentUser";
import { FieldHelp } from "./FieldHelp";

// Mirrors the server's expansion rule (apps/server/src/lib/execution-variables.ts)
// so the operator sees the value a tunnel will actually receive. The server stays
// the authority: this only previews it. A fresh RegExp per call keeps lastIndex
// from leaking between rows.
const variableReference = () => /\$(?:\$|\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

function expandPreview(value: string, variables: ExecutionVariables): string {
  if (!value.includes("$")) return value;
  return value.replace(variableReference(), (match, braced?: string, bare?: string) => {
    if (match === "$$") return "$";
    const name = (braced ?? bare ?? "").toUpperCase();
    return name in variables ? variables[name] ?? "" : match;
  });
}

function referencedVariableNames(value: string): string[] {
  return [...value.matchAll(variableReference())]
    .filter((match) => match[0] !== "$$")
    .map((match) => (match[1] ?? match[2] ?? "").toUpperCase());
}

export function nextVariableName(variables: ExecutionVariables): string {
  let index = Object.keys(variables).length + 1;
  while (`VARIABLE_${index}` in variables) index += 1;
  return `VARIABLE_${index}`;
}

export function AddVariableButton({ value, onChange, small = false }: { value: VariableSet; onChange: (value: VariableSet) => void; small?: boolean }) {
  return <button className={`button button-secondary${small ? " button-small" : ""}`} type="button" onClick={() => onChange({ ...value, variables: { ...value.variables, [nextVariableName(value.variables)]: "" } })}><Plus size={14} />Variable</button>;
}

export function SecretToggle({ name, secret, onChange }: { name: string; secret: boolean; onChange: (secret: boolean) => void }) {
  const label = secret ? `${name} is secret: staff can run scripts that use it but not read it` : `Make ${name} secret, so staff cannot read it`;
  return <button className={`icon-button variable-secret-toggle${secret ? " active" : ""}`} type="button" aria-pressed={secret} title={label} aria-label={`Secret ${name}`} onClick={() => onChange(!secret)}>{secret ? <Lock size={14} /> : <LockOpen size={14} />}</button>;
}

type VariableRow = { name: string; value: string; secret: boolean };

// A saved variable (one already present in `saved`, the persisted state this
// editor was opened with) starts collapsed to a read-only label with an Edit
// button, so a long list of already-configured values reads cleanly. A
// variable added this session (not yet saved) has no persisted identity to
// collapse to, so it's always shown as an editable row.
export function ExecutionVariablesEditor({ value: current, saved, onChange, builtIns = [] }: {
  value: VariableSet;
  saved: VariableSet;
  onChange: (value: VariableSet) => void;
  builtIns?: string[];
}) {
  // Staff are not shown the value of a saved secret: an empty one keeps it.
  const { isAdmin } = useCurrentUser();
  // What each open row held when it was opened, so cancelling can put it back.
  // Keyed by the row's current name, which moves when the row is renamed.
  const [open, setOpen] = useState<Map<string, VariableRow>>(new Map());
  const rows: VariableRow[] = Object.entries(current.variables).map(([name, value]) => ({ name, value, secret: current.secrets.includes(name) }));
  const emit = (next: VariableRow[]) => onChange({
    variables: Object.fromEntries(next.map((row) => [row.name, row.value])),
    secrets: next.filter((row) => row.secret).map((row) => row.name)
  });
  const replace = (name: string, next: VariableRow) => emit(rows.map((row) => row.name === name ? next : row));
  const close = (name: string) => setOpen((entries) => { const next = new Map(entries); next.delete(name); return next; });
  const edit = (row: VariableRow, patch: Partial<VariableRow>) => {
    const next = { ...row, ...patch };
    replace(row.name, next);
    const opened = open.get(row.name);
    if (opened && next.name !== row.name) setOpen((entries) => { const moved = new Map(entries); moved.delete(row.name); return moved.set(next.name, opened); });
  };
  const remove = (name: string) => { emit(rows.filter((row) => row.name !== name)); close(name); };
  // A row that was never saved has nothing to restore to, so cancelling drops it.
  const cancel = (name: string) => {
    const opened = open.get(name);
    if (!opened) return remove(name);
    replace(name, opened);
    close(name);
  };
  if (!rows.length) return <div className="quiet-empty">No variables configured at this scope.</div>;
  return <div className="execution-variable-editor">
    <div className="execution-variable-row execution-variable-row-header" aria-hidden="true"><span>Name</span><span>Value</span><span /></div>
    <div className="execution-variable-list">{rows.map((row, index) => {
      const { name, value, secret } = row;
      const isBuiltIn = builtIns.includes(name);
      const isSaved = name in saved.variables;
      const hidden = !isAdmin && saved.secrets.includes(name);
      if (!open.has(name) && isSaved) return <div className="execution-variable-row execution-variable-row-display" key={index}>
        <code className="execution-variable-name-label">{name}</code>
        <span className="execution-variable-value-label">{secret ? "Secret" : value || "—"}</span>
        <div className="execution-variable-row-actions">
          <button className="icon-button" type="button" title={`Edit ${name}`} aria-label={`Edit ${name}`} onClick={() => setOpen((entries) => new Map(entries).set(name, row))}><Pencil size={14} /></button>
        </div>
      </div>;
      return <div className="execution-variable-row" key={index} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); cancel(name); } }}>
        <input className="mono-input" value={name} disabled={isBuiltIn || hidden} onChange={(event) => edit(row, { name: event.target.value.toUpperCase() })} aria-label={`Variable name ${name}`} />
        <input value={value} placeholder={hidden ? "Unchanged" : undefined} onChange={(event) => edit(row, { value: event.target.value })} aria-label={`Value for ${name}`} />
        <div className="execution-variable-row-actions">
          {!hidden && <SecretToggle name={name} secret={secret} onChange={(next) => edit(row, { secret: next })} />}
          {open.has(name) && <button className="icon-button" type="button" title={`Done editing ${name}`} aria-label={`Done editing ${name}`} onClick={() => close(name)}><Check size={14} /></button>}
          <button className="icon-button" type="button" title={`Cancel editing ${name} (Esc)`} aria-label={`Cancel editing ${name}`} onClick={() => cancel(name)}><X size={14} /></button>
          <button className="icon-button account-delete" type="button" title={`Remove ${name}`} aria-label={`Remove ${name}`} disabled={isBuiltIn} onClick={() => remove(name)}><Trash2 size={15} /></button>
        </div>
      </div>;
    })}</div>
  </div>;
}

// Declared arguments are shown read-only until the operator opens a row with the
// pencil, matching how variables are edited. Removing an argument is only
// reachable from that opened row, so a definition the current version's runs
// depend on cannot be dropped with a single stray click.
export function ScriptArgumentsEditor({ argumentsList, onChange, description }: { argumentsList: ScriptArgument[]; onChange: (argumentsList: ScriptArgument[]) => void; description?: string }) {
  const [editingIndexes, setEditingIndexes] = useState<Set<number>>(new Set());
  // The definition a row held when it was opened. A row added this session has
  // no earlier state, so it is snapshotted as null and cancelling drops it.
  const [snapshots, setSnapshots] = useState<Map<number, ScriptArgument | null>>(new Map());
  const startEditing = (index: number, snapshot: ScriptArgument | null) => {
    setEditingIndexes((current) => new Set(current).add(index));
    setSnapshots((current) => new Map(current).set(index, snapshot));
  };
  const closeRow = (index: number) => {
    setEditingIndexes((current) => {
      if (!current.has(index)) return current;
      const next = new Set(current);
      next.delete(index);
      return next;
    });
    setSnapshots((current) => {
      if (!current.has(index)) return current;
      const next = new Map(current);
      next.delete(index);
      return next;
    });
  };
  const update = (index: number, patch: Partial<ScriptArgument>) =>
    onChange(argumentsList.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item));
  const add = () => {
    onChange([...argumentsList, { name: `ARGUMENT_${argumentsList.length + 1}`, defaultValue: "", description: "", required: false }]);
    startEditing(argumentsList.length, null);
  };
  // Rows after a removed one shift down, so the open-row set and the snapshots
  // shift with them.
  const shiftAfterRemoval = (index: number) => {
    setEditingIndexes((current) => new Set(
      [...current].filter((entry) => entry !== index).map((entry) => entry > index ? entry - 1 : entry)
    ));
    setSnapshots((current) => new Map(
      [...current].filter(([entry]) => entry !== index).map(([entry, snapshot]) => [entry > index ? entry - 1 : entry, snapshot])
    ));
  };
  const remove = (index: number) => {
    onChange(argumentsList.filter((_, itemIndex) => itemIndex !== index));
    shiftAfterRemoval(index);
  };
  const cancelEditing = (index: number) => {
    const snapshot = snapshots.get(index);
    if (snapshot) {
      onChange(argumentsList.map((item, itemIndex) => itemIndex === index ? snapshot : item));
      closeRow(index);
      return;
    }
    onChange(argumentsList.filter((_, itemIndex) => itemIndex !== index));
    shiftAfterRemoval(index);
  };
  return <section className="script-arguments-editor">
    <header><div><h3>Script arguments</h3><span>{description ?? "Defined per version: saving a change to this list creates a new script version."} The default value is used unless an operator maps the argument to a resolved variable or a custom value when preparing a run. Avoid naming an argument after a built-in ({TUNNEL_BUILT_IN_VARIABLES.join(", ")}) - the argument replaces it inside the script. <FieldHelp text="The server injects the tunnel identity built-ins into every execution. If a script declares an argument under one of those names, that argument's mapped value wins and the script no longer sees the tunnel identity value under that name. Pick a different argument name when the script needs both." /></span></div><button className="button button-secondary button-small" type="button" onClick={add}><Plus size={14} />Argument</button></header>
    {argumentsList.length ? <div className="script-argument-list">{argumentsList.map((argument, index) => {
      const shadowsBuiltIn = TUNNEL_BUILT_IN_VARIABLES.includes(argument.name.toUpperCase());
      // $NAME in a default value always resolves against the tunnel's variables.
      // If another argument carries that same name, the operator most likely
      // expected the argument's value, so point the ambiguity out.
      const argumentNames = new Set(argumentsList.map((item) => item.name.toUpperCase()));
      const clashingRefs = referencedVariableNames(argument.defaultValue).filter((name) => argumentNames.has(name));
      if (!editingIndexes.has(index)) return <div className="script-argument-row script-argument-row-display" key={index}>
        <code className="script-argument-name-label">{argument.name}{shadowsBuiltIn && <span className="script-argument-shadow-flag" title={`${argument.name} is a built-in tunnel identity variable. This argument replaces it inside the script.`}>shadows built-in</span>}</code>
        <span className="script-argument-value-label">{argument.defaultValue || "—"}{clashingRefs.length > 0 && <span className="script-argument-shadow-flag" title={`$${clashingRefs[0]} resolves to the VARIABLE ${clashingRefs[0]}, not to the argument of the same name. An argument name is not a variable name - keep them distinct to avoid confusion.`}>name clash</span>}</span>
        <span className="script-argument-value-label script-argument-description">{argument.description || "—"}</span>
        <span className="script-argument-required-label">{argument.required ? "Required" : ""}</span>
        <button className="icon-button" type="button" title={`Edit ${argument.name}`} aria-label={`Edit ${argument.name}`} onClick={() => startEditing(index, argument)}><Pencil size={14} /></button>
      </div>;
      return <div className="script-argument-row" key={index} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); cancelEditing(index); } }}>
        <label className="field"><span className="field-label">Name{shadowsBuiltIn && <span className="script-argument-shadow-flag">shadows built-in</span>}</span><input className={`mono-input${shadowsBuiltIn ? " input-warning" : ""}`} value={argument.name} onChange={(event) => update(index, { name: event.target.value.toUpperCase() })} /></label>
        <label className="field"><span className="field-label">Default value{clashingRefs.length > 0 && <span className="script-argument-shadow-flag" title={`$${clashingRefs[0]} resolves to the VARIABLE ${clashingRefs[0]}, not to the argument of the same name. An argument name is not a variable name - keep them distinct to avoid confusion.`}>name clash</span>}</span><input className={clashingRefs.length ? "input-warning" : undefined} value={argument.defaultValue} onChange={(event) => update(index, { defaultValue: event.target.value })} /></label>
        <label className="field script-argument-description"><span className="field-label">Description</span><input value={argument.description} placeholder="Optional operator context" onChange={(event) => update(index, { description: event.target.value })} /></label>
        <div className="field script-argument-required-field"><span className="field-label" aria-hidden="true">&nbsp;</span><label className="script-argument-required"><input type="checkbox" checked={argument.required} onChange={(event) => update(index, { required: event.target.checked })} />Required</label></div>
        <div className="field script-argument-delete-field"><span className="field-label" aria-hidden="true">&nbsp;</span><div className="script-argument-row-actions">
          <button className="icon-button" type="button" title={`Done editing ${argument.name}`} aria-label={`Done editing ${argument.name}`} onClick={() => closeRow(index)}><Check size={14} /></button>
          <button className="icon-button" type="button" title={`Cancel editing ${argument.name} (Esc)`} aria-label={`Cancel editing ${argument.name}`} onClick={() => cancelEditing(index)}><X size={14} /></button>
          <button className="icon-button account-delete" type="button" title={`Remove ${argument.name}`} aria-label={`Remove ${argument.name}`} onClick={() => remove(index)}><Trash2 size={15} /></button>
        </div></div>
      </div>;
    })}</div> : <div className="quiet-empty">This script has no declared arguments.</div>}
  </section>;
}

function effectiveArgumentValue(argument: ScriptArgument, bindings: ArgumentBindings, availableVariables: ExecutionVariables): string {
  const binding = bindings[argument.name] ?? { type: "custom" as const, value: argument.defaultValue };
  return binding.type === "variable" ? availableVariables[binding.variable] ?? "" : expandPreview(binding.value, availableVariables);
}

function argumentVariesPerTunnel(argument: ScriptArgument, bindings: ArgumentBindings, variesPerTunnelNames: string[]): boolean {
  const binding = bindings[argument.name] ?? { type: "custom" as const, value: argument.defaultValue };
  return binding.type === "variable"
    ? variesPerTunnelNames.includes(binding.variable)
    : referencedVariableNames(binding.value).some((name) => variesPerTunnelNames.includes(name));
}

// Required arguments whose value is known, right now, to be empty. An
// argument whose binding varies per tunnel is left out: its value on any
// particular tunnel can't be previewed here, so it isn't safe to call it
// "missing" - only a definite, guaranteed-empty value blocks the run.
export function missingRequiredArgumentNames(
  argumentsList: ScriptArgument[],
  bindings: ArgumentBindings,
  availableVariables: ExecutionVariables,
  variesPerTunnelNames: string[] = []
): string[] {
  return argumentsList
    .filter((argument) => argument.required)
    .filter((argument) => !argumentVariesPerTunnel(argument, bindings, variesPerTunnelNames))
    .filter((argument) => !effectiveArgumentValue(argument, bindings, availableVariables))
    .map((argument) => argument.name);
}

function variableOptionLabel(name: string, sources: Record<string, string> | undefined, secrets: string[]): string {
  return `${name}${sources?.[name] ? ` · ${sources[name]}` : ""}${secrets.includes(name) ? " · secret" : ""}`;
}

// Lets an operator decide, per declared argument, how it gets its value for
// one run: a literal custom value, or a mapping to one of the tunnel's
// resolved environment variables. Script arguments and environment variables
// are otherwise independent - this mapping only exists here, for this run.
export function ArgumentBindingsEditor({
  argumentsList,
  bindings,
  onChange,
  availableVariables,
  sources,
  secrets = [],
  variesPerTunnelNames = []
}: {
  argumentsList: ScriptArgument[];
  bindings: ArgumentBindings;
  onChange: (bindings: ArgumentBindings) => void;
  availableVariables: ExecutionVariables;
  sources?: Record<string, string>;
  secrets?: string[];
  variesPerTunnelNames?: string[];
}) {
  const { isAdmin } = useCurrentUser();
  const variableNames = Object.keys(availableVariables).sort();
  const selectable = isAdmin ? variableNames : variableNames.filter((name) => !secrets.includes(name));
  if (!argumentsList.length) return <div className="quiet-empty">This script has no declared arguments.</div>;
  const requiredNames = argumentsList.filter((argument) => argument.required).map((argument) => argument.name);
  const missingNames = missingRequiredArgumentNames(argumentsList, bindings, availableVariables, [...variesPerTunnelNames, ...secrets]);
  return <section className="argument-bindings-editor">
    <header>
      <h3>Script arguments</h3>
      <span>
        Fill each argument with a custom value, or map it to one of the tunnel's resolved environment variables.
        A custom value may embed variables as <code>$NAME</code> or <code>{"${NAME}"}</code> - for example <code>hello from $TUNNEL_NAME</code>.
        {" "}<FieldHelp text="Variables are resolved per tunnel at execution time, so one bulk run gives each tunnel its own value. Variables may reference other variables; a reference cycle is rejected and the run fails instead of executing. An unknown name is left as literal text rather than becoming empty. Write $$ for a literal dollar sign. Values are always passed as inert text: a value can never turn into executable script. An argument name is not a variable name: $NAME always resolves the variable NAME, never an argument that happens to share the name. If two arguments need to be combined, do that inside the script itself, which receives every resolved argument." />
      </span>
    </header>
    <div className="argument-binding-requirements">
      {requiredNames.length
        ? <span className={`argument-binding-requirements-summary${missingNames.length ? " argument-binding-requirements-missing" : ""}`}>
            {missingNames.length
              ? `Missing required argument${missingNames.length === 1 ? "" : "s"}: ${missingNames.join(", ")}`
              : `All required arguments have a value (${requiredNames.join(", ")})`}
          </span>
        : <span className="argument-binding-requirements-summary">No required arguments</span>}
    </div>
    <div className="argument-binding-list">{argumentsList.map((argument) => {
      const binding = bindings[argument.name] ?? { type: "custom" as const, value: argument.defaultValue };
      const usesSecret = argumentVariesPerTunnel(argument, bindings, secrets);
      const variesPerTunnel = argumentVariesPerTunnel(argument, bindings, variesPerTunnelNames);
      const effectiveValue = effectiveArgumentValue(argument, bindings, availableVariables);
      return <div className="argument-binding-row" key={argument.name}>
        <span className="field-label argument-binding-label">{argument.name}{argument.required && <small className="argument-binding-required-flag"> · required</small>}</span>
        <div className="argument-binding-type" role="radiogroup" aria-label={`Value source for ${argument.name}`}>
          <label><input type="radio" name={`argument-binding-type-${argument.name}`} checked={binding.type === "custom"} onChange={() => onChange({ ...bindings, [argument.name]: { type: "custom", value: argument.defaultValue } })} />Custom</label>
          <label><input type="radio" name={`argument-binding-type-${argument.name}`} checked={binding.type === "variable"} disabled={!selectable.length} onChange={() => onChange({ ...bindings, [argument.name]: { type: "variable", variable: selectable[0] ?? "" } })} />Variable</label>
        </div>
        {binding.type === "variable"
          ? <select value={binding.variable} onChange={(event) => onChange({ ...bindings, [argument.name]: { type: "variable", variable: event.target.value } })} aria-label={`Variable for ${argument.name}`}>
              {variableNames.map((name) => <option key={name} value={name} disabled={!selectable.includes(name)}>{variableOptionLabel(name, sources, secrets)}</option>)}
            </select>
          : <input value={binding.value} placeholder={argument.description || undefined} onChange={(event) => onChange({ ...bindings, [argument.name]: { type: "custom", value: event.target.value } })} aria-label={`Custom value for ${argument.name}`} />}
        {usesSecret
          ? <span className="argument-binding-preview argument-binding-preview-hint">Secret value</span>
          : variesPerTunnel
          ? <span className="argument-binding-preview argument-binding-preview-hint">Resolved per tunnel</span>
          : <code className="argument-binding-preview mono" title="Effective value at execution time">{effectiveValue || "—"}</code>}
      </div>;
    })}</div>
  </section>;
}

// An inline script has no saved version to declare arguments on and no
// earlier run to bind against, so declaring an argument and giving it a
// value for this run are the same step - unlike a saved script, where
// ScriptArgumentsEditor (authoring a version) and ArgumentBindingsEditor
// (preparing a run) are necessarily two different moments. defaultValue
// doubles as both: the value resolved for this run, and - unchanged - what
// becomes the argument's declared default if the execution is later saved
// as a script. A custom value may still embed variables as $NAME, resolved
// the same way as a saved script's custom binding.
export function InlineArgumentsEditor({
  argumentsList,
  onChange,
  availableVariables,
  sources,
  secrets = []
}: {
  argumentsList: ScriptArgument[];
  onChange: (argumentsList: ScriptArgument[]) => void;
  availableVariables: ExecutionVariables;
  sources?: Record<string, string>;
  secrets?: string[];
}) {
  const { isAdmin } = useCurrentUser();
  // Whether each row shows a free-text custom value or a variable picker.
  // Purely a display choice - inferred as "variable" the moment a row's
  // value is a single bare/braced reference, so switching modes never loses
  // or duplicates what the operator already typed.
  const [customModes, setCustomModes] = useState<Set<string>>(new Set());
  const variableNames = Object.keys(availableVariables).sort();
  const selectable = isAdmin ? variableNames : variableNames.filter((name) => !secrets.includes(name));
  const requiredNames = argumentsList.filter((argument) => argument.required).map((argument) => argument.name);
  const missingNames = missingRequiredArgumentNames(argumentsList, {}, availableVariables, secrets);
  const modeFor = (argument: ScriptArgument): "custom" | "variable" => {
    if (customModes.has(argument.name)) return "custom";
    const referenced = referencedVariableNames(argument.defaultValue);
    return referenced.length === 1 && (argument.defaultValue === `$${referenced[0]}` || argument.defaultValue === `\${${referenced[0]}}`) ? "variable" : "custom";
  };
  const update = (index: number, patch: Partial<ScriptArgument>) =>
    onChange(argumentsList.map((item, itemIndex) => itemIndex === index ? { ...item, ...patch } : item));
  const add = () => onChange([...argumentsList, { name: `ARGUMENT_${argumentsList.length + 1}`, defaultValue: "", description: "", required: false }]);
  const remove = (index: number) => onChange(argumentsList.filter((_, itemIndex) => itemIndex !== index));
  return <section className="inline-arguments-editor">
    <header>
      <div>
        <h3>Script arguments</h3>
        <span>
          Declared ad hoc for this run only - an inline script has no saved version to keep them on. The value given here is used now, and becomes this argument's default value if the execution is later saved as a script.
          {" "}<FieldHelp text="A custom value may embed variables as $NAME or ${NAME} - for example hello from $TUNNEL_NAME - resolved the same way as a saved script's custom binding. Variable mode binds directly to one of the tunnel's resolved environment variables instead. Avoid naming an argument after a built-in (TENANT_CODE, TUNNEL_NAME, TUNNEL_CODE) - the argument replaces it inside the script." />
        </span>
      </div>
      <button className="button button-secondary button-small" type="button" onClick={add}><Plus size={14} />Argument</button>
    </header>
    {argumentsList.length ? <>
      <div className="argument-binding-requirements">
        {requiredNames.length
          ? <span className={`argument-binding-requirements-summary${missingNames.length ? " argument-binding-requirements-missing" : ""}`}>
              {missingNames.length
                ? `Missing required argument${missingNames.length === 1 ? "" : "s"}: ${missingNames.join(", ")}`
                : `All required arguments have a value (${requiredNames.join(", ")})`}
            </span>
          : <span className="argument-binding-requirements-summary">No required arguments</span>}
      </div>
      <div className="inline-argument-list">{argumentsList.map((argument, index) => {
        const shadowsBuiltIn = TUNNEL_BUILT_IN_VARIABLES.includes(argument.name.toUpperCase());
        const mode = modeFor(argument);
        const effectiveValue = expandPreview(argument.defaultValue, availableVariables);
        return <div className="inline-argument-row" key={index}>
          <input className={`mono-input${shadowsBuiltIn ? " input-warning" : ""}`} value={argument.name} onChange={(event) => update(index, { name: event.target.value.toUpperCase() })} aria-label={`Argument name ${index + 1}`} />
          <div className="argument-binding-type" role="radiogroup" aria-label={`Value source for ${argument.name}`}>
            <label><input type="radio" name={`inline-argument-type-${index}`} checked={mode === "custom"} onChange={() => setCustomModes((current) => new Set(current).add(argument.name))} />Custom</label>
            <label><input type="radio" name={`inline-argument-type-${index}`} checked={mode === "variable"} disabled={!selectable.length} onChange={() => { setCustomModes((current) => { const next = new Set(current); next.delete(argument.name); return next; }); update(index, { defaultValue: selectable.length ? `$${selectable[0]}` : "" }); }} />Variable</label>
          </div>
          {mode === "variable"
            ? <select value={referencedVariableNames(argument.defaultValue)[0] ?? ""} onChange={(event) => update(index, { defaultValue: `$${event.target.value}` })} aria-label={`Variable for ${argument.name}`}>
                {variableNames.map((name) => <option key={name} value={name} disabled={!selectable.includes(name)}>{variableOptionLabel(name, sources, secrets)}</option>)}
              </select>
            : <input value={argument.defaultValue} onChange={(event) => update(index, { defaultValue: event.target.value })} aria-label={`Value for ${argument.name}`} placeholder="Custom value" />}
          <label className="inline-argument-required"><input type="checkbox" checked={argument.required} onChange={(event) => update(index, { required: event.target.checked })} />Required</label>
          {argumentVariesPerTunnel(argument, {}, secrets)
            ? <span className="argument-binding-preview argument-binding-preview-hint">Secret value</span>
            : <code className="argument-binding-preview mono" title="Effective value at execution time">{effectiveValue || "—"}</code>}
          <button className="icon-button account-delete" type="button" title={`Remove ${argument.name}`} aria-label={`Remove ${argument.name}`} onClick={() => remove(index)}><Trash2 size={15} /></button>
        </div>;
      })}</div>
    </> : <div className="quiet-empty">No arguments declared for this run yet.</div>}
  </section>;
}
