import { ExternalLink } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import type { WorkflowRunShownState, WorkflowStepState } from "../../../core";
import type { WorkflowShown, WorkflowThing } from "../workflows";
import { Time, WorkLink } from "./plugin-page-values";
import { Button } from "./ui/button";
import type { Failure } from "./workflow-requests";

export const RUN_STATES: Record<WorkflowRunShownState, string> = {
  waiting: "Waits for a decision",
  stuck: "Needs a look",
  running: "Running",
  done: "Done",
  stopped: "Stopped",
  replaced: "Replaced by a newer one",
};
export const STEP_STATES: Record<WorkflowStepState, string> = {
  open: "Not started",
  ready: "Starts now",
  running: "Running",
  asking: "Waits for a person",
  done: "Done",
  skipped: "Skipped",
  failed: "Failed",
  unclear: "Nobody knows if it worked",
};
type State = WorkflowRunShownState | WorkflowStepState;
const TONES: Partial<Record<State, string>> = {
  ...{ waiting: "wait", asking: "wait", stuck: "bad", failed: "bad", unclear: "bad" },
  ...{ running: "live", ready: "live", done: "ok" },
};
export const RunState = ({ state }: { state: WorkflowRunShownState }) => (
  <span className="wf-state" data-tone={TONES[state]}>
    {RUN_STATES[state]}
  </span>
);
export const StepState = ({ state }: { state: WorkflowStepState }) => (
  <span className="wf-state" data-tone={TONES[state]}>
    {STEP_STATES[state]}
  </span>
);

export const Outside = ({ href, children }: { href: string; children: ReactNode }) => (
  <a className="pp-link" href={href} target="_blank" rel="noopener noreferrer">
    {children}
    <ExternalLink size={12} aria-hidden="true" />
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
);

export function ThingLine({ thing }: { thing: WorkflowThing }) {
  const { title, link, work, group, count } = thing;
  const more = [group, count === null ? null : new Intl.NumberFormat().format(count)];
  return (
    <>
      {work ? <WorkLink work={work} /> : link ? <Outside href={link}>{title}</Outside> : title}
      <small>{more.filter((one) => one !== null).join(" · ")}</small>
    </>
  );
}

/* Security: Words from outside are plain text here. The server already decided which addresses open. */
export function Shown({ shown }: { shown: WorkflowShown }) {
  const { title, link, parts, things, hidden } = shown;
  return (
    <div className="wf-shown">
      {(title || link) && (
        <p className="wf-title">
          {link ? <Outside href={link}>{title ?? new URL(link).host}</Outside> : title}
        </p>
      )}
      {parts.length > 0 && (
        <dl>
          {parts.map(({ label, text, at }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{at === null ? text : <Time at={at} />}</dd>
            </div>
          ))}
        </dl>
      )}
      {things.length > 0 && (
        <ul>
          {things.map((thing) => (
            <li key={thing.id}>
              <ThingLine thing={thing} />
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <p className="pp-none">
          {hidden === 1
            ? "One more line is about work that you can't see."
            : `${hidden} more lines are about work that you can't see.`}
        </p>
      )}
    </div>
  );
}

export type Said = { text: string; bad: boolean };
export function Note({ note }: { note: Said | null }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (note) line.current?.focus();
  }, [note]);
  return (
    note && (
      <p
        ref={line}
        tabIndex={-1}
        role={note.bad ? "alert" : "status"}
        className="pp-note"
        data-bad={note.bad || undefined}
      >
        {note.text}
      </p>
    )
  );
}

export function NoPage({ failure, retry }: { failure: Failure | undefined; retry(): void }) {
  if (!failure)
    return (
      <p className="wp-empty" role="status">
        Loading…
      </p>
    );
  return (
    <div role="alert" className="wp-empty pp-message">
      <h2>{failure.status === 404 ? "This isn't here" : "This page didn't load"}</h2>
      <p>{failure.error}</p>
      <Button type="button" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

export const Stale = ({ text }: { text: string | undefined }) =>
  text ? <p role="alert">{text} What you see can be old. Paws keeps trying.</p> : null;
