import { useId, useRef, useState, type ReactNode } from "react";
import { journalCaught } from "../journal";
import { pressPluginButton } from "./plugin-requests";
import { SettingsRow, StatusGlyph } from "./ui/design";
import { Button } from "./ui/button";

type Fact = { name: string; text: string };
export type PluginAction = {
  id: string;
  label: string;
  kind: "check" | "connect" | "run";
  confirm?: string;
};
export type PluginStatus = { connected?: boolean; facts: Fact[] } | null;
type Result =
  | { kind: "status"; state: keyof typeof stateLabels; facts: Fact[] }
  | { kind: "message"; text: string }
  | { kind: "open"; url: string };

export const stateLabels = {
  working: "Working",
  limited: "Limited",
  rejected: "Key rejected",
  unreachable: "Can’t reach",
};

function Facts({ facts }: { facts: Fact[] }) {
  if (!facts.length) return null;
  return (
    <dl className="settings-facts">
      {facts.map(({ name, text }, index) => (
        <div key={index}>
          <dt>{name}</dt>
          <dd>{text}</dd>
        </div>
      ))}
    </dl>
  );
}

/* Invariant: Null is a plugin that didn't answer, and undefined one that has nothing to say. */
export function PluginFacts({
  status,
  children,
}: {
  status: PluginStatus | undefined;
  children?: ReactNode;
}) {
  if (status === undefined || (status && status.connected === undefined && !status.facts.length))
    return children ?? null;
  return (
    <SettingsRow label={children ? "Your connection" : "Connection"}>
      {status === null ? (
        <p className="ds-hint">The plugin didn’t answer. Reload the page to try again.</p>
      ) : (
        <>
          {status.connected !== undefined &&
            (status.connected ? (
              <span className="settings-ok">
                <StatusGlyph state="awaiting_input" label="Connected" />
              </span>
            ) : (
              <StatusGlyph state="queued" label="Not connected" />
            ))}
          <Facts facts={status.facts} />
        </>
      )}
      {children}
    </SettingsRow>
  );
}

/* Security: The server checks the address against the plugin's sites. This stops a `javascript:` address even if that check has a mistake. */
export function isWebPage(address: string): boolean {
  return URL.canParse(address) && new URL(address).protocol === "https:";
}

/* Invariant: A press sends the form as it is on the page. Nothing of it is saved. */
export function PluginActionBar({
  engine,
  pluginId,
  actions,
  form,
  unsaved = false,
  disabled = false,
  done,
  children,
}: {
  engine: string;
  pluginId: string;
  actions: PluginAction[];
  form?: { values?: Record<string, unknown>; secrets?: Record<string, string> };
  unsaved?: boolean;
  disabled?: boolean;
  done: () => Promise<void>;
  children?: ReactNode;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const questionId = useId();
  const [asking, setAsking] = useState<PluginAction>();
  const [running, setRunning] = useState<PluginAction>();
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  // Why: A button that was disabled or replaced loses the focus, and a person on the keyboard their place.
  const focus = (id: string) =>
    requestAnimationFrame(() => {
      const { activeElement } = document;
      if (activeElement && activeElement !== document.body && activeElement.isConnected) return;
      const buttons = [...(bar.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
      (buttons.find(({ dataset }) => dataset.action === id) ?? buttons[0])?.focus();
    });
  const question = (action: PluginAction) =>
    [
      action.confirm,
      action.kind === "connect" && unsaved && "This opens another page. Unsaved changes are lost.",
    ]
      .filter(Boolean)
      .join(" ");
  const press = async (action: PluginAction) => {
    setAsking(undefined);
    setRunning(action);
    setResult(undefined);
    setError("");
    try {
      const answer = await pressPluginButton(engine, { pluginId, action: action.id, ...form });
      const next: Result = answer.result;
      if (next.kind !== "open") setResult(next);
      else if (isWebPage(next.url)) return window.location.assign(next.url);
      else throw new Error("Paws didn’t open the page, because its address isn’t https.");
      if (action.kind !== "check") await done();
    } catch (caught) {
      journalCaught(caught, "plugin-actions.press", null);
      setError(caught instanceof Error ? caught.message : "Try again.");
    } finally {
      setRunning(undefined);
      focus(action.id);
    }
  };
  if (!actions.length && !children) return null;
  return (
    <div role="group" aria-label="Actions" className="settings-panel" ref={bar}>
      {asking ? (
        <>
          <p id={questionId}>{question(asking)}</p>
          <div className="settings-panel-actions">
            <Button
              autoFocus
              variant="outline"
              size="compact"
              onClick={() => {
                setAsking(undefined);
                focus(asking.id);
              }}
            >
              Cancel
            </Button>
            <Button
              size="compact"
              aria-describedby={questionId}
              disabled={disabled}
              onClick={() => void press(asking)}
            >
              {asking.label}
            </Button>
          </div>
        </>
      ) : (
        <div className="settings-panel-actions">
          {children}
          {actions.map((action) => (
            <Button
              key={action.id}
              data-action={action.id}
              variant="outline"
              size="compact"
              disabled={disabled || running !== undefined}
              onClick={() => (question(action) ? setAsking(action) : void press(action))}
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
      <div role="status" className="settings-panel">
        {running && <p className="ds-hint">{running.label}: waiting for the plugin…</p>}
        {result?.kind === "message" && <p>{result.text}</p>}
        {result?.kind === "status" && (
          <>
            <StatusGlyph
              state={result.state === "working" ? "completed" : "needs_human"}
              label={stateLabels[result.state]}
            />
            <Facts facts={result.facts} />
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
