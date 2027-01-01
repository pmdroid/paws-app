import { useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  WorkflowAsk,
  WorkflowForm,
  WorkflowPress,
  WorkflowPressResponse,
  WorkflowRunPage as RunPage,
  WorkflowRunStep,
} from "../workflows";
import type { WorkStatus, WorkStatusStep } from "../contract";
import type { Schema, Values } from "./plugin-fields";
import { FormFields } from "./plugin-form";
import { fieldLabel, Time, WorkLink } from "./plugin-page-values";
import { fullTime, statusText, statusTimes, stepNotes } from "./meaning";
import { routeHref } from "./route";
import { Button } from "./ui/button";
import { StatusGlyph } from "./ui/design";
import { Textarea } from "./ui/textarea";
import { NoPage, Note, Outside, Shown, Stale, ThingLine, type Said } from "./workflow-parts";
import { sendWorkflow, useLive } from "./workflow-requests";

type Do = WorkflowPress extends infer P ? (P extends unknown ? Omit<P, "seen"> : never) : never;
type Press = (what: Do) => Promise<boolean>;
type Acts = Readonly<{ press: Press; busy: boolean }>;

const SAID: Record<Do["do"], string> = {
  press: "Saved.",
  again: "Paws writes the text again.",
  write: "Your text is saved.",
  "it-worked": "Saved. The workflow goes on.",
  machine: "Saved.",
  retry: "Paws tries this step again.",
  stop: "The workflow is stopped.",
};

const emptyIn = ({ fields }: WorkflowForm, values: Values) =>
  fields.filter(({ name, required, schema, kind }) => {
    const value = values[name];
    const least = (schema as Schema).minLength || kind === "repository";
    return required && (value === undefined || (value === "" && least));
  });
/* Why: An empty text is a value too. The server says whether the next step needs it. */
const sent = ({ fields }: WorkflowForm, values: Values) =>
  Object.fromEntries(
    fields.map(({ name, kind }) => [name, values[name] ?? (kind === "text" ? "" : null)]),
  );

function FormOf({
  form,
  label,
  busy,
  save,
  cancel,
}: {
  form: WorkflowForm;
  label: string;
  busy: boolean;
  save(value: Values): Promise<boolean>;
  cancel(): void;
}) {
  const [values, setValues] = useState<Values>(form.value);
  const [note, setNote] = useState<Said | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = sent(form, values);
    const empty = emptyIn(form, value);
    if (empty.length)
      return setNote({ text: `Fill in ${empty.map(fieldLabel).join(", ")}.`, bad: true });
    if (await save(value)) cancel();
  };
  return (
    <form
      className="settings-panel wf-form"
      aria-label={label}
      onSubmit={(event) => void submit(event)}
    >
      <FormFields fields={form.fields} values={values} set={setValues} />
      <Note note={note} />
      <div className="settings-panel-actions">
        <Button type="submit" disabled={busy}>
          {label}
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={cancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function AskAgain({ step, press, busy }: Acts & { step: string }) {
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState("");
  if (!open)
    return (
      <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
        Plan again
      </Button>
    );
  return (
    <form
      className="settings-panel wf-form"
      aria-label="Plan again"
      onSubmit={(event) => {
        event.preventDefault();
        void press({ do: "again", step, ...(hint.trim() ? { hint } : {}) });
      }}
    >
      <div className="settings-panel-field">
        <span aria-hidden="true">What should be different?</span>
        <Textarea
          aria-label="What should be different?"
          maxLength={2000}
          value={hint}
          onChange={(event) => setHint(event.target.value)}
        />
        <small className="ds-hint">Paws writes a new text. What you changed here is lost.</small>
      </div>
      <div className="settings-panel-actions">
        <Button type="submit" disabled={busy}>
          Plan again
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function Ask({ ask, press, busy }: Acts & { ask: WorkflowAsk }) {
  const { step, form, show, notes, missing, buttons, mayAskAgain } = ask;
  const [base, setBase] = useState<Values>(form?.value ?? {});
  const [values, setValues] = useState<Values>(base);
  const [belongsTo, setBelongsTo] = useState<string | null>(null);
  const newer = form !== null && !same(form.value, base);
  if (newer && same(values, base)) {
    setBase(form.value);
    setValues(form.value);
  }
  const mine = newer && !same(values, base);
  const things = notes.flatMap((note) => note.things);
  const choose = (choice: string) =>
    void press({
      ...{ do: "press", step, choice },
      ...(form && !same(values, form.value) ? { value: sent(form, values) } : {}),
      ...(belongsTo === null ? {} : { belongsTo }),
    });
  return (
    <section className="wf-ask" aria-label={ask.title}>
      <h2>{ask.title}</h2>
      {mine && (
        <div role="alert" className="wf-newer">
          <p>There is a newer text, and you changed the older one.</p>
          <div className="settings-panel-actions">
            <Button
              type="button"
              onClick={() => {
                setBase(form.value);
                setValues(form.value);
              }}
            >
              Show the newer text
            </Button>
            <Button type="button" variant="outline" onClick={() => setBase(form.value)}>
              Keep mine
            </Button>
          </div>
        </div>
      )}
      {missing.length > 0 && (
        <div className="wf-missing">
          <p>This is missing here:</p>
          <ul>
            {missing.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      )}
      {form && (
        <div className="settings-panel wf-form">
          <FormFields fields={form.fields} values={values} set={setValues} />
        </div>
      )}
      <Shown shown={show} />
      {notes.map((note, index) => (
        <div key={index} className="wf-notes">
          <h3>What Paws found</h3>
          <Shown shown={note} />
        </div>
      ))}
      {things.length > 0 && (
        <fieldset className="wf-belongs">
          <legend>Does it belong to something that exists?</legend>
          <label>
            <input
              type="radio"
              name={`belongs-${step}`}
              checked={belongsTo === null}
              onChange={() => setBelongsTo(null)}
            />
            No, it is new
          </label>
          {things.map((thing) => (
            <label key={thing.id}>
              <input
                type="radio"
                name={`belongs-${step}`}
                checked={belongsTo === thing.id}
                onChange={() => setBelongsTo(thing.id)}
              />
              <span>
                <ThingLine thing={thing} />
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <div className="settings-panel-actions wf-choices">
        {buttons.map(({ choice, label }, index) => (
          <Button
            key={choice}
            type="button"
            variant={index === 0 ? "default" : "outline"}
            disabled={busy || mine}
            onClick={() => choose(choice)}
          >
            {label}
          </Button>
        ))}
        {mayAskAgain && <AskAgain {...{ step, press, busy }} />}
      </div>
    </section>
  );
}

function StepActions({ step, press, busy }: Acts & { step: WorkflowRunStep }) {
  const [open, setOpen] = useState<"write" | "worked" | null>(null);
  const { name, write, worked, mayRetry } = step;
  const form = open === "write" ? write : open === "worked" ? worked : null;
  if (form)
    return (
      <FormOf
        {...{ form, busy }}
        label={open === "write" ? "Save this text" : "It worked"}
        save={(value) => press({ do: open === "write" ? "write" : "it-worked", step: name, value })}
        cancel={() => setOpen(null)}
      />
    );
  if (!write && !worked && !mayRetry) return null;
  return (
    <div className="settings-panel-actions">
      {worked && (
        <Button
          type="button"
          disabled={busy}
          onClick={() =>
            worked.fields.length
              ? setOpen("worked")
              : void press({ do: "it-worked", step: name, value: {} })
          }
        >
          It worked
        </Button>
      )}
      {mayRetry && (
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void press({ do: "retry", step: name })}
        >
          Retry
        </Button>
      )}
      {write && (
        <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen("write")}>
          Write it yourself
        </Button>
      )}
    </div>
  );
}

function Times({ status, now }: { status: Parameters<typeof statusTimes>[0]; now: string }) {
  return statusTimes(status, now).map(({ at, text }) => (
    <time key={text} dateTime={at} title={fullTime(at)}>
      {text}
    </time>
  ));
}

/* Invariant: The words of the page of its work: the same line, the same meaning. */
function Now({ status, now }: { status: WorkStatus; now: string }) {
  return (
    <div className="wf-now">
      <StatusGlyph state={status.means} />
      <span>{statusText(status)}</span>
      <Times status={status} now={now} />
    </div>
  );
}

function Step({
  step,
  status,
  now,
  press,
  busy,
}: Acts & { step: WorkflowRunStep; status: WorkStatusStep | undefined; now: string }) {
  const { title, state, tries, says, reason, hint, by, choice, result, looked, optional } = step;
  const facts = [
    choice && `Chose “${choice}”`,
    by && (choice ? `by ${by}` : `By ${by}`),
    tries > 1 && `Try ${tries}`,
    optional && state !== "done" && status?.means !== "failed" && "The workflow goes on without it",
  ].filter((one) => one);
  const has = result !== null || looked !== null;
  return (
    <li className="wf-step" data-means={status?.means}>
      <div className="wf-step-head">
        <h3>{title}</h3>
        {status && <StatusGlyph state={status.means} />}
      </div>
      {status && (
        <p className="wf-says">
          {[status.line, ...stepNotes(status)].join(" · ")} <Times status={status} now={now} />
        </p>
      )}
      {says?.detail && <p className="wf-facts wf-detail">{says.detail}</p>}
      {facts.length > 0 && <p className="wf-facts">{facts.join(" · ")}</p>}
      {reason && <p className="wf-reason">{reason}</p>}
      {state === "unclear" && (
        <p>
          It may have changed something outside of Paws. Check there first. Then say that it worked,
          or run it again.
        </p>
      )}
      {hint && <p className="wf-facts">Your hint: {hint}</p>}
      {has && (
        <details>
          <summary>Show the result</summary>
          {result && <Shown shown={result} />}
          {looked && (
            <div className="wf-shown">
              <p>
                Looked at commit <code>{looked.commit?.slice(0, 12) ?? "unknown"}</code>
              </p>
              {looked.commands.length > 0 && (
                <>
                  <p>Commands that ran on the virtual machine:</p>
                  <pre>{looked.commands.join("\n")}</pre>
                </>
              )}
            </div>
          )}
        </details>
      )}
      <StepActions {...{ step, press, busy }} />
    </li>
  );
}

function Stop({ press, busy }: Acts) {
  const [sure, setSure] = useState(false);
  if (!sure)
    return (
      <Button type="button" variant="outline" disabled={busy} onClick={() => setSure(true)}>
        Stop
      </Button>
    );
  return (
    <div className="settings-panel-actions" role="group" aria-label="Stop this workflow?">
      <span>Nothing more happens then, and you can't undo it.</span>
      <Button type="button" disabled={busy} onClick={() => void press({ do: "stop" })}>
        Stop it
      </Button>
      <Button type="button" variant="outline" disabled={busy} onClick={() => setSure(false)}>
        Cancel
      </Button>
    </div>
  );
}

const Fact = ({ name, children }: { name: string; children: ReactNode }) => (
  <div>
    <dt>{name}</dt>
    <dd>{children}</dd>
  </div>
);

function About({ page }: { page: RunPage }) {
  const { file, team, work, why, trigger, since, workflowTitle } = page;
  return (
    <aside className="wp-rail wf-about" aria-label="About this run">
      <dl>
        <Fact name="Workflow">{workflowTitle}</Fact>
        {team && <Fact name="Team">{team}</Fact>}
        <Fact name="Started">
          <Time at={since} />
        </Fact>
        {file && (
          <Fact name="File">
            {file.link ? <Outside href={file.link}>{file.path}</Outside> : <code>{file.path}</code>}
            {file.commit && <small> at {file.commit.slice(0, 7)}</small>}
          </Fact>
        )}
        {work && (
          <Fact name="Work">
            <WorkLink work={work} />
          </Fact>
        )}
        {why && <Fact name="Why this workflow">{why}</Fact>}
      </dl>
      <h2>{trigger.title}</h2>
      <Shown shown={trigger.shown} />
    </aside>
  );
}

export function WorkflowRun({ id }: { id: string }) {
  const { came, stale, reload, take } = useLive<RunPage>(`/runs/${encodeURIComponent(id)}`);
  const [note, setNote] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  if (!came || !("value" in came)) return <NoPage failure={came} retry={reload} />;
  const page = came.value;

  const press: Press = async (what) => {
    if (sending.current) return false;
    sending.current = true;
    setBusy(true);
    setNote(null);
    const answer = await sendWorkflow<WorkflowPressResponse>(
      "POST",
      `/runs/${encodeURIComponent(id)}`,
      { ...what, seen: page.revision },
    );
    sending.current = false;
    setBusy(false);
    if (!("value" in answer)) {
      setNote({
        text: answer.status
          ? answer.error
          : `${answer.error} Look at this page again before you repeat it.`,
        bad: true,
      });
      reload();
      return false;
    }
    if (answer.value.kind === "refused") {
      setNote({ text: answer.value.reason, bad: true });
      reload();
      return false;
    }
    take(answer.value.page);
    if (answer.value.kind === "changed") {
      setNote({
        ...{ bad: true },
        text: "This changed in the meantime, so nothing was saved. This is the newer one.",
      });
      return false;
    }
    setNote({ text: SAID[what.do], bad: false });
    return true;
  };
  const acts = { press, busy };
  return (
    <div className="wp-view wf-run" aria-busy={busy}>
      <header className="wf-head">
        <div>
          <h1>{page.title}</h1>
          <Now status={page.status} now={page.generatedAt} />
        </div>
        {page.open && !page.blocked && <Stop {...acts} />}
      </header>
      <Stale text={stale} />
      <Note note={note} />
      {page.blocked && <p role="status">{page.blocked}</p>}
      {page.replacedBy && (
        <p>
          <a className="pp-link" href={routeHref({ view: "workflowRun", id: page.replacedBy })}>
            Open the newer run
          </a>
        </p>
      )}
      <div className="wp-split">
        <div className="wf-main">
          {!page.blocked &&
            page.asks.map((ask) => <Ask key={`${id} ${ask.step}`} ask={ask} {...acts} />)}
          {!page.blocked &&
            page.machines.map(({ step, title, repository, minutes }) => (
              <section key={step} className="wf-ask" aria-label={title}>
                <h2>{title}</h2>
                <p>
                  A coding agent wants to look into this in{" "}
                  <strong>{repository ?? "a repository"}</strong> on a virtual machine of its own,
                  for up to {minutes} minutes. The machine costs money. Nothing is changed or
                  merged.
                </p>
                <div className="settings-panel-actions">
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() => void press({ do: "machine", step, go: true })}
                  >
                    Start the virtual machine
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void press({ do: "machine", step, go: false })}
                  >
                    Continue without it
                  </Button>
                </div>
              </section>
            ))}
          <h2>Steps</h2>
          <ol className="wf-steps">
            {page.steps.map((step) => (
              <Step
                key={step.name}
                step={step}
                status={page.status.steps.find((one) => one.id === step.name)}
                now={page.generatedAt}
                {...acts}
              />
            ))}
          </ol>
        </div>
        <About page={page} />
      </div>
    </div>
  );
}
