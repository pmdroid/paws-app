import { RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { CheckView, RepositoryChecksView } from "../repository-checks";
import { journalCaught } from "../journal";
import { routeHref } from "./route";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { NativeSelect } from "./ui/native-select";
import { Textarea } from "./ui/textarea";

type Loaded<T> = { value?: T; error?: string };

async function read<T>(path: string, signal: AbortSignal): Promise<Loaded<T>> {
  try {
    const response = await fetch(path, { signal });
    const body = (await response.json()) as T & { error?: string };
    return response.ok ? { value: body } : { error: body.error ?? "Paws couldn't load this." };
  } catch (caught) {
    if (!signal.aborted) journalCaught(caught, "repositories-page.read", null);
    return { error: "Paws couldn't load this. Reload to try again." };
  }
}

function useRead<T>(path: string): Loaded<T> & { loading: boolean; retry(): void } {
  const [state, setState] = useState<Loaded<T> & { path?: string }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void read<T>(path, abort.signal).then((next) => {
      if (!abort.signal.aborted)
        setState((before) => ({
          ...next,
          path,
          ...(next.value === undefined && before.value !== undefined
            ? { value: before.value }
            : {}),
        }));
    });
    return () => abort.abort();
  }, [path, attempt]);
  return {
    ...state,
    loading: state.path !== path,
    retry: () => setAttempt((count) => count + 1),
  };
}

export function RepositoriesPage({ repository }: { repository: string | null }) {
  return (
    <div className="op-page repo-checks">
      {repository === null ? <RepositoryList /> : <Checks key={repository} name={repository} />}
    </div>
  );
}

function Failed({ error, retry }: { error: string; retry(): void }) {
  return (
    <>
      <p role="alert">{error}</p>
      <Button type="button" onClick={retry}>
        Try again
      </Button>
    </>
  );
}

function RepositoryList() {
  const { value, error, retry } = useRead<{ repositories: string[] }>("/api/repositories");
  return (
    <>
      <header className="extra-heading">
        <div>
          <h1>Repositories</h1>
          <p>Open a repository to see the checks its work has to pass.</p>
        </div>
      </header>
      {error && <Failed error={error} retry={retry} />}
      {!value && !error && <p>Loading repositories…</p>}
      {value?.repositories.length === 0 && (
        <p>You have no repositories in this workspace. Local folders aren't shown here.</p>
      )}
      {!!value?.repositories.length && (
        <ul className="repo-list">
          {value.repositories.map((name) => (
            <li key={name}>
              <a href={routeHref({ view: "repositories", id: name })}>{name}</a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Checks({ name }: { name: string }) {
  const [query, setQuery] = useState("");
  const { value, error, loading, retry } = useRead<RepositoryChecksView>(
    `/api/repositories/${name.split("/").map(encodeURIComponent).join("/")}/checks${query}`,
  );
  const files = new Map<string, CheckView[]>();
  for (const check of value?.checks ?? [])
    files.set(check.file, [...(files.get(check.file) ?? []), check]);
  return (
    <>
      <header className="extra-heading">
        <div>
          <h1>{value?.repository ?? name}</h1>
          <p>
            Checks on main
            {value && (
              <>
                {" · "}
                <code>{value.mainCommit.slice(0, 7)}</code>
              </>
            )}
          </p>
        </div>
      </header>
      {!value && !error && <p>Loading checks…</p>}
      {!value && error && <Failed error={error} retry={retry} />}
      {value?.error && (
        <div className="repo-problem" role="alert">
          <b>The checks on main don't load</b>
          <p>{value.error}</p>
        </div>
      )}
      {value && !value.error && value.policyDigest === null && (
        <p>
          This repository has no checks. Add <code>.agents/closeout.yaml</code> on main to define
          them.
        </p>
      )}
      {value && value.checks.length > 0 && (
        <Preview
          view={value}
          asked={query}
          error={error}
          loading={loading}
          ask={(next) => (next === query ? retry() : setQuery(next))}
        />
      )}
      {value?.rulecheck && (
        <p>
          {RULECHECK_RESULT_LABEL} also reads the rules in <code>.rulecheck/rules</code>
          {value.rulecheck === "enforce"
            ? ", and work waits until it passes."
            : " and reports what it finds, without holding work."}
        </p>
      )}
      {[...files].map(([file, checks]) => (
        <section key={file} aria-label={file}>
          <h2 className="repo-file">{file}</h2>
          <ul className="repo-list">
            {checks.map((check) => (
              <Check key={check.id} check={check} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function Check({ check }: { check: CheckView }) {
  const { plugin } = check;
  const facts: [string, string[] | undefined][] = [
    ["Files", check.paths],
    ["Except", check.except],
    ["Waits for", check.after],
    ["Skipped by profile", check.skippedBy],
    ["Added by profile", check.addedBy],
  ];
  return (
    <li data-check={check.id}>
      <div className="line repo-check">
        <b>{check.id}</b>
        <span>
          {plugin
            ? `${plugin.id} · ${plugin.label === plugin.id ? "plugin" : plugin.label}${plugin.version ? ` ${plugin.version}` : ""}`
            : check.kind}
        </span>
        {check.optional && <Badge variant="neutral">Optional</Badge>}
        {plugin?.hold && <Badge>Holds work</Badge>}
      </div>
      {plugin?.hold && <p>{plugin.hold}</p>}
      <dl>
        {facts.map(([label, values]) =>
          values?.length ? (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{values.join(", ")}</dd>
            </div>
          ) : null,
        )}
        {check.minChangedLines !== undefined && (
          <div>
            <dt>From</dt>
            <dd>{check.minChangedLines} changed lines</dd>
          </div>
        )}
      </dl>
    </li>
  );
}

function Preview({
  view,
  asked,
  error,
  loading,
  ask,
}: {
  view: RepositoryChecksView;
  asked: string;
  error: string | undefined;
  loading: boolean;
  ask(query: string): void;
}) {
  const paths = useRef<HTMLTextAreaElement>(null);
  const route = useRef<HTMLSelectElement>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const files = (paths.current?.value ?? "")
      .split("\n")
      .map((path) => path.trim())
      .filter(Boolean);
    const query = new URLSearchParams(files.map((file) => ["paths", file]));
    if (route.current?.value) query.set("route", route.current.value);
    ask(`?${query}`);
  };
  const { preview } = view;
  const judged = new URLSearchParams(asked);
  return (
    <section className="repo-preview" aria-label="Preview">
      <h2>Which checks would run?</h2>
      <form onSubmit={submit}>
        <label>
          Changed files, one per line
          <Textarea ref={paths} name="paths" required rows={3} placeholder="src/app.ts" />
        </label>
        {view.routes.length > 0 && (
          <label>
            Routing rule
            <NativeSelect ref={route} name="route">
              <option value="">None</option>
              {view.routes.map(({ name, profile }) => (
                <option key={name} value={name}>
                  {profile ? `${name} (profile ${profile})` : name}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <Button type="submit" disabled={loading}>
          Show checks
        </Button>
      </form>
      <p className="ds-hint">
        Line counts aren't known here, so <code>max_lines</code> and <code>minChangedLines</code>{" "}
        aren't checked. Paws gives work the first routing rule that fits it, so choose that rule to
        see its profile.
      </p>
      <div aria-live="polite">
        {asked && !loading && error && <p role="alert">{error}</p>}
        {asked && !loading && !error && preview && (
          <>
            <p>
              For {judged.getAll("paths").join(", ")}
              {judged.has("route") && ` with the rule ${judged.get("route")}`}:
            </p>
            {preview.error && <p role="alert">{preview.error}</p>}
            {preview.note && <p>{preview.note}</p>}
            <ul className="repo-list">
              {preview.checks.map((check) => (
                <li key={check.id} data-preview={check.id}>
                  <div className="line repo-check">
                    <b>{check.id}</b>
                    <span className={check.runs ? "good" : undefined}>
                      {check.runs ? "Runs" : "Doesn't run"}
                    </span>
                  </div>
                  {check.reason && <p>{check.reason}</p>}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
