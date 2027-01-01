import { WORKFLOW_RUN_SHOWN_STATES } from "../../../core";
import { useState } from "react";
import {
  type WorkflowFile,
  type WorkflowRunLine,
  type WorkflowRunsResponse,
  type WorkflowsResponse,
} from "../workflows";
import { Time } from "./plugin-page-values";
import { routeHref } from "./route";
import { Button } from "./ui/button";
import { NativeSelect, NativeSelectOption } from "./ui/native-select";
import { NoPage, Note, Outside, RunState, RUN_STATES, Stale, type Said } from "./workflow-parts";
import { sendWorkflow, useLive } from "./workflow-requests";
import { WorkflowSettings } from "./workflow-settings";

export { WorkflowRun } from "./workflow-run";

const FOLDER = ".paws/workflows/";
const TABS = [
  { tab: "runs", label: "Runs", href: () => routeHref({ view: "workflows" }) },
  { tab: "files", label: "Files", href: () => routeHref({ view: "workflows", tab: "files" }) },
  {
    ...{ tab: "settings", label: "Settings" },
    href: () => routeHref({ view: "workflows", tab: "settings" }),
  },
] as const;
type Tab = (typeof TABS)[number]["tab"];
type Shows = Exclude<Tab, "settings">;
type Show = { search: string; show(search: string): void };

function First({ overview, admin }: { overview: WorkflowsResponse; admin: boolean }) {
  const { source, files } = overview;
  if (!source)
    return (
      <div className="wp-empty pp-message">
        <h2>First choose where your workflows live</h2>
        <p>
          A workflow says what Paws does with new work, step by step. It is a file in one of your
          repositories.
        </p>
        {admin ? (
          <a className="pp-link" href={routeHref({ view: "workflows", tab: "settings" })}>
            Choose the repository
          </a>
        ) : (
          <p>An admin chooses the repository.</p>
        )}
      </div>
    );
  if (files.length) return null;
  return (
    <div className="wp-empty pp-message">
      <h2>{source.readAt === null ? "Paws didn't read the files yet" : "Add your first file"}</h2>
      <p>
        Put a file into <code>{FOLDER}</code> on the main branch of{" "}
        <strong>{source.repository}</strong>. Paws reads it by itself after the push. The file{" "}
        <code>default.yaml</code> says what happens with issues.
      </p>
    </div>
  );
}

function RunRow({ run }: { run: WorkflowRunLine }) {
  const { id, title, workflowTitle, team, state, since, waitsForMe } = run;
  return (
    <li className="wf-row">
      <div>
        <a className="pp-open" href={routeHref({ view: "workflowRun", id })}>
          {title}
        </a>
        <small>
          {[workflowTitle, team].filter((one) => one !== null).join(" · ")} · <Time at={since} />
        </small>
      </div>
      {waitsForMe && <strong className="wf-mine">Waits for you</strong>}
      <RunState state={state} />
    </li>
  );
}

function RunsPart({ query, after }: { query: string; after?: string }) {
  const [more, setMore] = useState(false);
  const params = new URLSearchParams(query);
  if (after) params.set("after", after);
  const { came, stale, reload } = useLive<WorkflowRunsResponse>(`/runs?${params.toString()}`);
  if (!came || !("value" in came)) return <NoPage failure={came} retry={reload} />;
  const { runs, next } = came.value;
  return (
    <>
      <Stale text={stale} />
      {!runs.length && !after && (
        <p className="wp-empty">
          {query ? "No run fits this filter." : "Nothing has started yet. New work shows up here."}
        </p>
      )}
      <ul className="wf-rows">
        {runs.map((run) => (
          <RunRow key={run.id} run={run} />
        ))}
      </ul>
      {next &&
        (more ? (
          <RunsPart query={query} after={next} />
        ) : (
          <Button type="button" variant="outline" onClick={() => setMore(true)}>
            Show more
          </Button>
        ))}
    </>
  );
}

function Runs({ overview, search, show }: Show & { overview: WorkflowsResponse }) {
  const params = new URLSearchParams(search);
  const { teams, files } = overview;
  const filters = [
    {
      ...{ name: "state", label: "State" },
      options: WORKFLOW_RUN_SHOWN_STATES.map((state) => [state, RUN_STATES[state]] as const),
    },
    { ...{ name: "team", label: "Team" }, options: teams.map((team) => [team, team] as const) },
    {
      ...{ name: "workflow", label: "Workflow" },
      options: files.map(({ id, title }) => [id, title ?? id] as const),
    },
  ];
  const query = new URLSearchParams(
    filters.flatMap(({ name }) => {
      const value = params.get(name);
      return value ? [[name, value]] : [];
    }),
  ).toString();
  const set = (name: string, value: string) => {
    const next = new URLSearchParams(query);
    if (value) next.set(name, value);
    else next.delete(name);
    show(next.size ? `?${next.toString()}` : "");
  };
  return (
    <>
      <div className="pp-tools wf-tools">
        {filters.map(({ name, label, options }) => (
          <label key={name} className="pp-filter">
            <span>{label}</span>
            <NativeSelect
              size="sm"
              aria-label={label}
              value={params.get(name) ?? ""}
              onChange={(event) => set(name, event.target.value)}
            >
              <NativeSelectOption value="">All</NativeSelectOption>
              {options.map(([value, text]) => (
                <NativeSelectOption key={value} value={value}>
                  {text}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
        ))}
      </div>
      <RunsPart key={query} query={query} />
    </>
  );
}

function FileRow({ file }: { file: WorkflowFile }) {
  const { path, link, title, team, triggers, problem, runs } = file;
  return (
    <li className="wf-file">
      <div className="wf-step-head">
        <h3>{title ?? path.slice(path.lastIndexOf("/") + 1)}</h3>
        {!runs && (
          <span className="wf-state" data-tone="bad">
            Can't start
          </span>
        )}
      </div>
      <p className="wf-facts">
        {link ? <Outside href={link}>{path}</Outside> : <code>{path}</code>}
        {team && ` · Team ${team}`}
      </p>
      {triggers.map(({ title: trigger, settings }, index) => (
        <p key={index}>
          Starts with: {trigger}
          {settings.length > 0 &&
            ` (${settings.map(({ name, value }) => `${name}: ${value}`).join("; ")})`}
        </p>
      ))}
      {problem && (
        <p className="wf-reason">
          {problem}
          {runs && " Until it is right, Paws uses the last version that was."}
        </p>
      )}
    </li>
  );
}

function Files({ overview, reload }: { overview: WorkflowsResponse; reload(): void }) {
  const { source, files } = overview;
  const [note, setNote] = useState<Said | null>(null);
  const [asked, setAsked] = useState<{ readAt: number | null } | null>(null);
  if (!source) return null;
  const reading = asked !== null && asked.readAt === source.readAt;
  const readAgain = async () => {
    setNote(null);
    setAsked({ readAt: source.readAt });
    const answer = await sendWorkflow<object>("POST", "/read");
    if ("value" in answer) return reload();
    setAsked(null);
    setNote({ text: answer.error, bad: true });
  };
  return (
    <>
      <div className="wf-source">
        <p>
          From <strong>{source.repository}</strong>
          {source.commit && (
            <>
              , commit{" "}
              {source.link ? (
                <Outside href={source.link}>{source.commit.slice(0, 7)}</Outside>
              ) : (
                <code>{source.commit.slice(0, 7)}</code>
              )}
            </>
          )}
          {source.readAt !== null && (
            <>
              , read <Time at={source.readAt} />
            </>
          )}
        </p>
        <Button type="button" variant="outline" onClick={() => void readAgain()}>
          Read again
        </Button>
      </div>
      {reading && <p role="status">Paws reads the files now. This takes a moment.</p>}
      <Note note={note} />
      {source.problem && (
        <p role="alert" className="wf-reason">
          {source.problem}
        </p>
      )}
      <ul className="wf-rows">
        {files.map((file) => (
          <FileRow key={file.id} file={file} />
        ))}
      </ul>
    </>
  );
}

function Overview({ tab, admin, ...at }: Show & { tab: Shows; admin: boolean }) {
  const { came, stale, reload } = useLive<WorkflowsResponse>("");
  if (!came || !("value" in came)) return <NoPage failure={came} retry={reload} />;
  const overview = came.value;
  return (
    <>
      <Stale text={stale} />
      <First {...{ overview, admin }} />
      {tab === "files" ? <Files {...{ overview, reload }} /> : <Runs overview={overview} {...at} />}
    </>
  );
}

export function WorkflowsPage({ tab, admin, ...at }: Show & { tab: Tab; admin: boolean }) {
  return (
    <div className="wp-view wf-page">
      <h1 className="sr-only">Workflows</h1>
      <nav className="inner-tabs wf-tabs" aria-label="Workflows">
        {TABS.map((one) =>
          one.tab === "settings" && !admin ? null : (
            <a key={one.tab} href={one.href()} aria-current={one.tab === tab ? "page" : undefined}>
              {one.label}
            </a>
          ),
        )}
      </nav>
      {tab === "settings" ? <WorkflowSettings /> : <Overview tab={tab} admin={admin} {...at} />}
    </div>
  );
}
