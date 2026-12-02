import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import type { ItemState } from "../../contract";

const status = {
  queued: ["queued", "Queued"],
  planning: ["running", "Planning"],
  running: ["running", "Running"],
  awaiting_input: ["awaiting", "Needs input"],
  verifying: ["verifying", "Closeout"],
  merge_queue: ["merge", "Merge queue"],
  merged: ["merged", "Merged"],
  completed: ["merged", "Completed"],
  stopped: ["stopped", "Stopped"],
  needs_human: ["human", "Needs a person"],
} as const satisfies Record<ItemState, readonly [string, string]>;

const ring = <circle cx="7" cy="7" r="5.2" strokeWidth="1.5" />;
const half = <path d="M7 3.6a3.4 3.4 0 010 6.8z" fill="currentColor" stroke="none" />;
const filled = <circle cx="7" cy="7" r="6" fill="currentColor" stroke="none" />;

const shapes = {
  queued: <circle cx="7" cy="7" r="5.2" strokeWidth="1.5" strokeDasharray="2.2 2.2" />,
  running: (
    <>
      {ring}
      {half}
    </>
  ),
  verifying: (
    <>
      {ring}
      <circle cx="7" cy="7" r="3.4" fill="currentColor" stroke="none" opacity=".35" />
      {half}
    </>
  ),
  awaiting: (
    <>
      {ring}
      <circle cx="7" cy="7" r="1.8" fill="currentColor" stroke="none" />
    </>
  ),
  merge: (
    <>
      {ring}
      <path d="M4.8 7h4.4M7.6 5.2 9.4 7l-1.8 1.8" />
    </>
  ),
  merged: (
    <>
      {filled}
      <path d="m4.4 7.2 1.9 1.9 3.3-3.8" stroke="var(--g0)" />
    </>
  ),
  human: (
    <>
      {filled}
      <path d="m5 5 4 4m0-4-4 4" stroke="var(--g0)" />
    </>
  ),
  stopped: (
    <>
      {ring}
      <path d="m4.6 9.4 4.8-4.8" />
    </>
  ),
};

export function StatusGlyph({
  state,
  glyphOnly = false,
}: {
  state: ItemState;
  glyphOnly?: boolean;
}) {
  const [shape, label] = status[state];
  const glyph = (
    <svg
      className={`ds-glyph ds-glyph-${shape}`}
      viewBox="0 0 14 14"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={glyphOnly ? "img" : undefined}
      aria-label={glyphOnly ? label : undefined}
      aria-hidden={glyphOnly ? undefined : true}
    >
      {shapes[shape]}
    </svg>
  );
  return glyphOnly ? (
    glyph
  ) : (
    <span className="ds-status">
      {glyph}
      {label}
    </span>
  );
}

export function GridRow({
  selected,
  columnHead,
  className = "",
  ...props
}: ComponentProps<"div"> & {
  selected?: boolean;
  columnHead?: boolean;
}) {
  return (
    <div
      {...props}
      className={`ds-row ${columnHead ? "ds-column-head " : ""}${className}`}
      data-selected={selected || undefined}
    />
  );
}

export function GroupHeader({
  state,
  name,
  count,
}: {
  state: ItemState;
  name: string;
  count: number;
}) {
  return (
    <h2 className="ds-group">
      <span aria-hidden="true">
        <StatusGlyph state={state} glyphOnly />
      </span>
      {name}
      <span className="ds-count">{count}</span>
    </h2>
  );
}

export function Toolbar({
  title,
  tabs,
  filters,
}: {
  title: string;
  tabs?: ReactNode;
  filters?: ReactNode;
}) {
  return (
    <header className="ds-toolbar">
      <h1>{title}</h1>
      {tabs && (
        <nav aria-label="Filters" className="ds-tabs">
          {tabs}
        </nav>
      )}
      <div className="ds-filters">{filters}</div>
    </header>
  );
}

export function FilterTab({
  label,
  count,
  active,
  ...props
}: ComponentProps<"button"> & {
  label: string;
  count: number;
  active: boolean;
}) {
  return (
    <button {...props} className="ds-tab" type="button" aria-pressed={active}>
      {label}
      <span className="ds-count">{count}</span>
    </button>
  );
}

export function FilterChip(props: ComponentProps<"button">) {
  return <button {...props} className="ds-chip" type="button" />;
}

export function focusFilterOnSlash(input: HTMLInputElement) {
  const document = input.ownerDocument;
  const Element = document.defaultView?.Element;
  const keydown = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.key !== "/" ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      !Element ||
      !(event.target instanceof Element) ||
      event.target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="dialog"]',
      ) ||
      document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ||
      input.disabled ||
      input.getClientRects().length === 0
    )
      return;
    event.preventDefault();
    input.focus();
  };
  document.addEventListener("keydown", keydown);
  return () => document.removeEventListener("keydown", keydown);
}

export function FilterField({
  label = "Filter",
  ...props
}: Omit<ComponentProps<"input">, "ref"> & { label?: string }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (field.current) return focusFilterOnSlash(field.current);
  }, []);
  return (
    <label className="ds-filter-field">
      <kbd aria-hidden="true" className="ds-key">
        /
      </kbd>
      <input {...props} ref={field} type="search" aria-label={label} placeholder={label} />
    </label>
  );
}

export function SettingsSection({ children }: { children: ReactNode }) {
  return <h2 className="ds-settings-section">{children}</h2>;
}

export function SettingsRow({
  label,
  controlId,
  hint,
  children,
}: {
  label: string;
  controlId?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="ds-setting">
      <div>
        {controlId ? <label htmlFor={controlId}>{label}</label> : <span>{label}</span>}
        {hint && (
          <p id={controlId && `${controlId}-hint`} className="ds-hint">
            {hint}
          </p>
        )}
      </div>
      <div className="ds-controls">{children}</div>
    </div>
  );
}

export function SettingsFold({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children: ReactNode;
}) {
  return (
    <details className="ds-fold">
      <summary className="ds-setting">
        <span>{label}</span>
        <span className="ds-fold-value">
          {value}
          <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
            <path d="m4 6 4 4 4-4" />
          </svg>
        </span>
      </summary>
      {children}
    </details>
  );
}

export function SettingsChoice({
  kind,
  label,
  hint,
  ...props
}: Omit<ComponentProps<"input">, "type"> & {
  kind: "checkbox" | "radio" | "toggle";
  label: string;
  hint?: string;
}) {
  return (
    <label className="ds-choice">
      <input
        {...props}
        type={kind === "radio" ? "radio" : "checkbox"}
        role={kind === "toggle" ? "switch" : undefined}
      />
      <span className={`ds-choice-mark ds-choice-${kind}`} aria-hidden="true" />
      <span>
        {label}
        {hint && <small className="ds-hint">{hint}</small>}
      </span>
    </label>
  );
}

export function SaveBar(props: ComponentProps<"div">) {
  return <div {...props} className="ds-save-bar" />;
}

export function KeyboardFooter({
  shortcuts,
}: {
  shortcuts: readonly (readonly [string, string])[];
}) {
  return (
    <footer className="ds-keyboard-footer" aria-label="Keyboard shortcuts">
      {shortcuts.map(([key, label]) => (
        <span key={key} data-key={key}>
          <kbd className="ds-key">{key}</kbd>
          {label}
        </span>
      ))}
    </footer>
  );
}
