import { SettingsHelp } from "./ui/settings-help";
import { checksPath } from "./repository-path";
import { RULECHECK_RESULT_LABEL } from "../rulecheck-report";
import {
  ArrowRight,
  Camera,
  FileCode2,
  ListChecks,
  ScanSearch,
  ShieldCheck,
  Terminal,
  type LucideIcon,
  CheckCircle2,
  ChevronRight,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Info,
  Search,
  TriangleAlert,
} from "lucide-react";
import type { ViewStatus } from "./issue-tracker";
import { OVERVIEW_API_PATH, type OverviewResponse } from "../contract";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { CheckView, RepositoryChecksView } from "../repository-checks";
import { journalCaught } from "../journal";
import { runningCodeHost } from "./running-code-host";
import { routeHref, pluginHref } from "./route";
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

type Summary = { summary?: (value: ViewStatus | null) => void; admin?: boolean; local?: boolean };

export function RepositoriesPage({
  repository,
  ...props
}: Summary & { repository: string | null }) {
  return repository === null ? (
    <RepositoryList {...props} />
  ) : (
    <div className="repository-policy repo-checks">
      <Checks key={repository} name={repository} {...props} />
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

type Folder = { id: string; name: string; branch: string };
type Directory = { repositories: string[]; folders?: Folder[] };
type Entry = Folder & { local: boolean };
const issueLink = (name: string) =>
  routeHref({ view: "issues", id: null }) + "?repo=" + encodeURIComponent(name);

function usePolicies(entries: Entry[]) {
  const [views, save] = useState<Map<string, Loaded<RepositoryChecksView>>>(new Map());
  const [limit, increase] = useState(20);
  const next = useRef(0);
  useEffect(() => {
    next.current = 0;
    save(new Map());
  }, [entries]);
  useEffect(() => {
    const abort = new AbortController();
    let cursor = next.current;
    async function run() {
      while (!abort.signal.aborted && cursor < Math.min(entries.length, limit)) {
        const entry = entries[cursor++];
        if (!entry) return;
        const view = await read<RepositoryChecksView>(
          checksPath(entry.id) + "?policy=1",
          abort.signal,
        );
        if (!abort.signal.aborted) save((before) => new Map(before).set(entry.id, view));
      }
    }
    void Promise.all(Array.from({ length: 3 }, run)).then(() => {
      if (!abort.signal.aborted) next.current = limit;
    });
    return () => abort.abort();
  }, [entries, limit]);
  return { views, more: entries.length > limit ? () => increase(limit + 20) : null };
}
function policyState(view?: Loaded<RepositoryChecksView>) {
  const value = view?.value;
  if (!value?.mainCommit) return "unknown";
  return value.error || value.checks.some((check) => check.plugin?.hold) ? "blocked" : "ready";
}
function PolicyFlag({ view }: { view: Loaded<RepositoryChecksView> | undefined }) {
  const repo = view?.value;
  const status = policyState(view);
  const statusText =
    status === "unknown"
      ? view?.error
        ? "Unavailable"
        : "Unchecked"
      : status === "ready"
        ? "Ready"
        : repo?.error
          ? repo.error.includes("missing")
            ? "Missing policy"
            : "Invalid policy"
          : "Holds work";
  const StatusIcon =
    status === "unknown" ? Info : status === "ready" ? CheckCircle2 : TriangleAlert;
  return (
    <span className={"repo-flag " + status}>
      <StatusIcon size={14} />
      {statusText}
    </span>
  );
}
export function ProjectRepositories({ repositories }: { repositories: string[] }) {
  const entries = useMemo(
    () => repositories.map((name) => ({ id: name, name, local: false, branch: "" })),
    [repositories],
  );
  const { views, more } = usePolicies(entries);
  return (
    <>
      {repositories.map((name) => {
        const view = views.get(name);
        const error = view?.value?.error;
        const description = error
          ? "Work paused · " +
            (error.includes("ci_fix_attempts") ? "Invalid CI fix limit" : "Review policy")
          : "Source and verification policy";
        return (
          <a className="item-link" key={name} href={routeHref({ view: "repositories", id: name })}>
            <FolderGit2 size={17} />
            <span>
              <b>{name}</b>
              <small className="ds-hint">{description}</small>
            </span>
            <span className="item-extra">
              <PolicyFlag view={view} />
            </span>
            <ChevronRight size={15} />
          </a>
        );
      })}
      {more && (
        <button type="button" onClick={more}>
          Check more policies
        </button>
      )}
    </>
  );
}
function RepositoryList({ summary, local, admin }: Summary) {
  const { value, error, retry } = useRead<Directory>("/api/repositories");
  const { value: overview } = useRead<OverviewResponse>(OVERVIEW_API_PATH);
  const entries = useMemo(
    () => [
      ...(value?.repositories ?? []).map((name) => ({
        id: name,
        name,
        branch: "main",
        local: false,
      })),
      ...(value?.folders ?? []).map((folder) => ({ ...folder, local: true })),
    ],
    [value],
  );
  const { views, more } = usePolicies(entries);
  const [filter, selectFilter] = useState("all");
  const [q, setQ] = useState("");
  const state = (entry: Entry) => policyState(views.get(entry.id));
  const options = [
    ["all", "All"],
    ["ready", "Ready"],
    ["blocked", "Needs attention"],
    ["unknown", "Unchecked"],
  ] as const;
  const list = entries.filter(
    (entry) =>
      entry.name.toLowerCase().includes(q.trim().toLowerCase()) &&
      (filter === "all" || state(entry) === filter),
  );
  const blocked = entries.filter((entry) => state(entry) === "blocked");
  const invalid = blocked.filter((entry) => views.get(entry.id)?.value?.error);
  const issueCounts = new Map<string, number>();
  for (const issue of overview?.issues ?? []) {
    if (issue.repository)
      issueCounts.set(issue.repository, (issueCounts.get(issue.repository) ?? 0) + 1);
  }
  const total = entries.length;
  const errors = invalid.length;
  const firstInvalid = invalid[0]?.id;
  const errorFile =
    firstInvalid && views.get(firstInvalid)?.value?.error?.includes("closeout.yaml")
      ? "closeout.yaml"
      : "paws.yaml";
  const holds = blocked.length - errors;
  useEffect(() => {
    if (value)
      summary?.(
        errors
          ? {
              tone: "warn",
              label: errors + (errors === 1 ? " invalid policy" : " invalid policies"),
              detail: "Review " + errorFile,
              ...(firstInvalid
                ? { href: routeHref({ view: "repositories", id: firstInvalid }) }
                : {}),
            }
          : holds
            ? { tone: "warn", label: holds + " need attention" }
            : {
                tone: total ? "accent" : "mute",
                label: total + (total === 1 ? " repository" : " repositories"),
              },
      );
    return () => summary?.(null);
  }, [summary, errors, holds, total, value, firstInvalid, errorFile]);
  if (error) return <Failed error={error} retry={retry} />;
  if (!value) return <p>Loading repositories…</p>;
  return (
    <div className="repo-browser">
      <h1 className="sr-only">Repositories</h1>
      <div className="repo-toolbar">
        <div className="repo-filters" role="group" aria-label="Filter repositories">
          {options.map(([key, label]) => {
            const count = entries.filter((entry) => key === "all" || state(entry) === key).length;
            if (key === "unknown" && !count && filter !== key) return null;
            return (
              <button key={key} aria-pressed={key === filter} onClick={() => selectFilter(key)}>
                {label} <span>{count}</span>
              </button>
            );
          })}
        </div>
        <label className="repo-search">
          <Search size={14} />
          <input
            type="search"
            aria-label="Find a repository"
            placeholder="Find a repository"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
      </div>
      <div className="repo-grid repo-columns" aria-hidden="true">
        <span>Repository</span>
        <span>Policy</span>
        <span>Check pipeline</span>
        <span>Revision</span>
        <span>Issues</span>
      </div>
      <ul aria-label="Known repositories">
        {list.map((entry) => {
          const view = views.get(entry.id);
          const repo = view?.value;
          const probes = repo?.policy?.probes ?? 0;
          const issueCount = issueCounts.get(entry.name) ?? 0;
          return (
            <li className="repo-grid repo-row" key={entry.id}>
              <a href={routeHref({ view: "repositories", id: entry.id })} className="repo-name">
                <FolderGit2 size={17} />
                <span>
                  <strong>{entry.name}</strong>
                  <small>
                    <GitBranch size={12} />
                    {entry.local ? "Local folder · " + entry.branch : entry.branch}
                  </small>
                </span>
              </a>
              <span className="repo-state">
                <PolicyFlag view={view} />
              </span>
              <span className="repo-count" title={view?.error ?? repo?.error}>
                {!repo?.mainCommit
                  ? "No policy snapshot"
                  : repo.error
                    ? repo.error.includes("ci_fix_attempts")
                      ? "Invalid CI fix limit"
                      : "Review policy"
                    : repo.checks.filter((c) => c.kind !== "rule").length +
                      " checks" +
                      (probes ? " · " + probes + " probes" : "")}
              </span>
              <code className="repo-revision">{repo?.mainCommit?.slice(0, 7) ?? "—"}</code>
              <a
                href={issueLink(entry.name)}
                className="repo-issues"
                aria-label={"View issues for " + entry.name}
              >
                {overview?.issues
                  ? issueCount + (issueCount === 1 ? " issue" : " issues")
                  : "Issues"}{" "}
                <ArrowRight size={13} />
              </a>
              <ChevronRight className="repo-next" size={15} />
            </li>
          );
        })}
      </ul>
      {more && <Button onClick={more}>Check next repositories</Button>}
      {!list.length && (
        <div className="repo-empty">
          <FolderGit2 size={22} />
          <p>
            {!total ? "No repositories connected yet." : "No repositories match these filters."}
          </p>
          {total ? (
            <button
              onClick={() => {
                selectFilter("all");
                setQ("");
              }}
            >
              Clear filters
            </button>
          ) : admin ? (
            <a href={routeHref({ view: "projects", id: null }) + "?view=setup"}>
              {local ? "Add a local project" : "Add a project"}
            </a>
          ) : (
            <p>Repository access is managed by your workspace admin.</p>
          )}
        </div>
      )}
    </div>
  );
}

function commandLocation(view: RepositoryChecksView, check: CheckView) {
  if (check.kind !== "command") return;
  return check.runInCi && !view.folder ? "Pull request CI" : "Runner";
}

function commandLocations(view: RepositoryChecksView) {
  const locations = new Set(view.checks.map((check) => commandLocation(view, check)));
  locations.delete(undefined);
  return locations.size > 1 ? "Runner and CI" : locations.values().next().value;
}

function Checks({ name, summary, admin, local }: Summary & { name: string }) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("Pipeline");
  const [example, changeExample] = useState("");
  const { value, error, loading, retry } = useRead<RepositoryChecksView>(
    checksPath(name) + (query ? query + "&policy=1" : "?policy=1"),
  );
  const { value: directory } = useRead<Directory>("/api/repositories");
  const guide = runningCodeHost()?.guide;
  const blocked = value?.checks.some((check) => check.plugin?.hold);
  useEffect(() => {
    if (value || error)
      summary?.(
        error
          ? { tone: "warn", label: "Policy unavailable" }
          : value?.error
            ? {
                tone: "warn",
                label: "Invalid policy",
                detail: value.error.includes("closeout.yaml")
                  ? "Review closeout.yaml"
                  : "Review paws.yaml",
              }
            : blocked
              ? { tone: "warn", label: "Holds work" }
              : { tone: "ok", label: "Policy valid" },
      );
    return () => summary?.(null);
  }, [value, blocked, summary, error]);
  if (!value) return error ? <Failed error={error} retry={retry} /> : <p>Loading checks…</p>;
  const policy = value.policy;
  const closeoutCount = value.checks.filter((c) => c.kind !== "rule").length;
  const pipelineSummary = [
    `${closeoutCount} Closeout checks`,
    `${policy?.preparation.length ?? 0} setup`,
    ...(policy?.probes ? [`${policy.probes} probes`] : []),
  ].join(" · ");
  const groups = policy?.groups ?? [];
  const group = groups.find((item) => item.title === tab);
  const fact = (label: string) =>
    groups.flatMap((g) => g.facts).find((f) => f.label === label)?.value;
  const files = [
    ...new Set([
      ".agents/paws.yaml",
      ...(value.policyDigest ? [".agents/closeout.yaml"] : []),
      ...value.checks.map((c) => c.file),
    ]),
  ];
  const sources = admin ? files.map((file) => file.replace(/^\.agents\//, "")) : [];
  const selectedSource = files[sources.indexOf(tab)];
  const title = value.folder?.name ?? name;
  const names = [
    ...(directory?.repositories ?? []).map((id) => ({ id, name: id })),
    ...(directory?.folders ?? []),
  ];
  const scoped = { ...value, ...(error || loading ? { preview: undefined } : {}) };
  const ask = (next: string) => (next === query ? retry() : setQuery(next));

  return (
    <>
      <h1 className="sr-only">{title}</h1>
      <div className="settings-head">
        <NativeSelect
          aria-label="Switch repository"
          value={name}
          onChange={(e) =>
            window.location.assign(routeHref({ view: "repositories", id: e.target.value }))
          }
        >
          {!names.some((n) => n.id === name) && <option value={name}>{title}</option>}
          {names.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <nav className="inner-tabs" aria-label="Sections">
        {[
          "Pipeline",
          ...groups.map((g) => g.title),
          ...(admin && !local && guide ? ["Access"] : []),
          ...sources,
        ].map((label) => (
          <button
            key={label}
            aria-current={tab === label ? "page" : undefined}
            onClick={() => setTab(label)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="ws-layout">
        <div className="settings-body">
          {tab === "Access" && admin && guide ? (
            <>
              <h2>Repository access</h2>
              <a className="file-link" href={pluginHref(guide.id)}>
                Manage repositories and team access in {guide.label} <ArrowRight size={14} />
              </a>
            </>
          ) : selectedSource ? (
            <PolicySource file={selectedSource} view={value} />
          ) : group ? (
            <dl className="ws-facts">
              {group.facts.map(({ label, value: display, source }, i) => (
                <div key={label + i}>
                  <dt>
                    {label}
                    <small className="block ds-hint">{source}</small>
                  </dt>
                  <dd>{display}</dd>
                </div>
              ))}
            </dl>
          ) : value.error ? (
            <div className="repo-problem" role="alert">
              <b>Policy needs attention</b>
              <p>{value.error}</p>
              <p>Correct the file on {value.folder?.branch ?? "main"} and try again.</p>
              <Button onClick={retry}>Try again</Button>
            </div>
          ) : value.policyDigest === null ? (
            <p>
              This repository has no checks. Add <code>.agents/closeout.yaml</code> on{" "}
              {value.folder?.branch ?? "main"} to define them.
            </p>
          ) : (
            <>
              <div className="pipe-control">
                <div>
                  <h2>Check pipeline</h2>
                  <small className="ds-hint" aria-live="polite">
                    {pipelineSummary}
                  </small>
                </div>
                <div>
                  <NativeSelect
                    aria-label="Preview changed files"
                    value={example}
                    disabled={loading}
                    onChange={(e) => {
                      const next = e.target.value;
                      changeExample(next);
                      if (next === "custom") {
                        setQuery("");
                        return;
                      }
                      ask(next ? "?" + new URLSearchParams({ paths: next }).toString() : "");
                    }}
                  >
                    <option value="">All configured checks</option>
                    <option value="src/index.ts">Source change</option>
                    <option value="docs/guide.md">Documentation only</option>
                    <option value=".agents/paws.yaml">Policy change</option>
                    <option value="custom">Enter changed files…</option>
                  </NativeSelect>
                </div>
              </div>
              {policy?.profiles.map((profile) => (
                <details className="info-fold" key={profile}>
                  <summary>Check profile · {profile}</summary>
                  <dl className="ws-facts">
                    {(["skippedBy", "addedBy"] as const).map((key) => (
                      <div key={key}>
                        <dt>{key === "skippedBy" ? "Skips" : "Adds"}</dt>
                        <dd>
                          {value.checks
                            .filter((c) => c[key].includes(profile))
                            .map((c) => c.id)
                            .join(", ") || "None"}
                        </dd>
                      </div>
                    ))}
                    <div>
                      <dt>Routing rules</dt>
                      <dd>
                        {value.routes
                          .filter((r) => r.profile === profile)
                          .map((r) => r.name)
                          .join(", ") || "No routing rule selects this profile"}
                      </dd>
                    </div>
                  </dl>
                  <p>Changed paths alone do not select a profile.</p>
                </details>
              ))}
              <div hidden={example !== "custom"}>
                <Preview view={value} asked={query} error={error} loading={loading} ask={ask} />
              </div>
              {example && example !== "custom" && (
                <div className="match-caption">
                  <code>{example}</code>
                  <span role="status">
                    {loading
                      ? "Checking paths…"
                      : (error ?? value.preview?.error ?? value.preview?.note ?? "Path rules only")}
                  </span>
                </div>
              )}
              <Pipeline view={scoped} />
              {value.rulecheck && (
                <p>
                  {RULECHECK_RESULT_LABEL} also reads the rules in <code>.rulecheck/rules</code>
                  {value.rulecheck === "enforce"
                    ? ", and work waits until it passes."
                    : " and reports what it finds, without holding work."}
                </p>
              )}
            </>
          )}
        </div>
        <aside>
          <section>
            <h2>Policy source</h2>
            <div className="flex-line">
              <GitBranch size={15} />
              {value.folder ? "Local copy" : "main"}
              <code className="chip">{value.mainCommit.slice(0, 7)}</code>
            </div>
            {files.map((file, i) => {
              const bad =
                value.error &&
                (file.endsWith("paws.yaml")
                  ? !value.error.includes("closeout.yaml")
                  : value.error.includes(file));
              const flag = (
                <span className={"repo-flag " + (bad ? "blocked" : "ready")}>
                  {bad ? <TriangleAlert size={14} /> : <CheckCircle2 size={14} />}
                  {bad ? "Invalid policy" : "Ready"}
                </span>
              );
              return admin ? (
                <button className="file-link" key={file} onClick={() => setTab(sources[i]!)}>
                  <FileCode2 size={15} />
                  {file} {flag}
                </button>
              ) : (
                <div className="file-link" key={file}>
                  {file.replace(/^\.agents\//, "")}
                  {flag}
                </div>
              );
            })}
            <p>
              {local
                ? "Commit changes to both policy files in the Git folder."
                : "Snapshot from main. Changes go through a pull request."}
            </p>
          </section>
          {!value.error && policy && (
            <section>
              <h2>{local ? "Before acceptance" : "Before merge"}</h2>
              <dl className="ws-facts">
                {[
                  ["Test location", commandLocations(value)],
                  [
                    RULECHECK_RESULT_LABEL,
                    value.rulecheck === "enforce"
                      ? "Enforce"
                      : value.rulecheck === "shadow"
                        ? "Shadow"
                        : null,
                  ],
                  ["Retry scope", fact("Scope")],
                  ["Failed attempts", fact("Attempts per check")],
                ].map(([label, data]) =>
                  data ? (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{data}</dd>
                    </div>
                  ) : null,
                )}
              </dl>
              {fact("Scope") && (
                <button className="ws-link" onClick={() => setTab("Retries & gates")}>
                  Retry and gate details <ArrowRight size={14} />
                </button>
              )}
            </section>
          )}
          {tab === "Pipeline" && !value.error && (
            <section>
              <h2>Path preview</h2>
              <p>
                Choose a change to see which steps apply. Expand a step for commands and path rules.
                Runtime order can vary.
              </p>
              <p>This is a policy preview. No checks have run.</p>
            </section>
          )}
          <section>
            <h2>Related</h2>
            <a className="ws-link" href={routeHref({ view: "repositories", id: null })}>
              {local ? "All folders" : "All repositories"} <ArrowRight size={14} />
            </a>
            {admin && !local && guide && (
              <button className="ws-link" onClick={() => setTab("Access")}>
                Repository access <ArrowRight size={14} />
              </button>
            )}
            <a className="ws-link" href={issueLink(title)}>
              Repository issues <ArrowRight size={14} />
            </a>
          </section>
        </aside>
      </div>
    </>
  );
}

function PolicySource({ view, file }: { view: RepositoryChecksView; file: string }) {
  const facts =
    view.policy?.groups.flatMap((group) =>
      group.facts.filter((f) => f.source === file).map((f) => ({ ...f, group: group.title })),
    ) ?? [];
  return (
    <section>
      <h2>{file}</h2>
      <p className="ds-hint">
        Policy values at {view.mainCommit.slice(0, 7)}. Credentials and unknown command arguments
        are hidden.
      </p>
      {view.error && <p role="alert">{view.error}</p>}
      <dl className="ws-facts">
        {facts.map((f, i) => (
          <div key={f.label + i}>
            <dt>
              {f.group} · {f.label}
            </dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>
      <Pipeline view={view} file={file} />
    </section>
  );
}

const checkLabels: Record<string, string> = {
  install: "Install dependencies",
  lint: "Lint",
  format: "Formatting",
  typecheck: "Type check",
  "build-dashboard": "Build dashboard",
  test: "Tests",
  links: "Documentation links",
  knip: "Unused code and dependencies",
  proof: "End-to-end proofs",
  "visual-proof": "Screenshots or video",
  "independent-review": "Independent review",
  "security-review": "Security review",
  "adversarial-review": "Adversarial review",
  "migrations-append-only": "Append-only migrations",
  "restart-and-ask-from-loop": "Work item transitions",
  "rules-change": RULECHECK_RESULT_LABEL + " changes",
};

const stages: [string, LucideIcon, string[]][] = [
  ["Setup", Terminal, ["setup"]],
  ["Commands", ListChecks, ["command"]],
  ["Evidence", Camera, ["evidence", "preview"]],
  ["Reviews", ShieldCheck, ["review"]],
  ["Rule probes", ScanSearch, ["rule"]],
  ["Other checks", ListChecks, []],
];
function Pipeline({ view, file }: { view: RepositoryChecksView; file?: string }) {
  const [only, toggle] = useState(false);
  const steps = [...(view.policy?.preparation ?? []), ...view.checks].filter(
    (c) => !file || c.file === file,
  );
  const preview = file ? undefined : view.preview;
  const runs = (c: CheckView) => preview?.checks.find((item) => item.id === c.id);
  const groups = stages
    .map(([label, Icon, kinds]) => {
      const checks = steps.filter((check) =>
        kinds.length
          ? kinds.includes(check.kind)
          : !stages.some((stage) => stage[2].includes(check.kind)),
      );
      const active = checks.filter((c) => runs(c)?.runs !== false);
      return { id: "stage-" + label.replaceAll(" ", "-"), label, Icon, checks, active };
    })
    .filter((g) => g.checks.length);
  const filtered = !!preview && !preview.error && only;
  return (
    <div className="pipe">
      {preview && !preview.error && (
        <div className="match-caption">
          <span>
            {preview.checks.filter((c) => c.runs).length} of {preview.checks.length} steps apply
          </span>
          <button onClick={() => toggle(!only)}>
            {only ? "Show all steps" : "Hide unmatched"}
          </button>
        </div>
      )}
      <nav className="jump-stages" aria-label="Check groups">
        {groups.map((g) => (
          <button
            key={g.id}
            disabled={filtered && !g.active.length}
            onClick={() => document.getElementById(g.id)?.scrollIntoView({ block: "start" })}
          >
            {g.label}
            <span>{g.active.length}</span>
          </button>
        ))}
      </nav>
      {groups.map(({ id, label, Icon, checks, active }) =>
        filtered && !active.length ? null : (
          <section key={id} id={id} className="pipe-group" aria-label={label}>
            <span className="stage-icon">
              <Icon size={16} />
            </span>
            <div className="pipe-name">
              <h2>{label}</h2>
              <span className="count">
                {preview ? active.length + " / " + checks.length : checks.length}
              </span>
            </div>
            {(filtered ? active : checks).map((c) => (
              <Check key={c.id} check={c} location={commandLocation(view, c)} verdict={runs(c)} />
            ))}
          </section>
        ),
      )}
      {!file && (
        <section className="pipe-group">
          <span className="stage-icon">
            <GitPullRequest size={16} />
          </span>
          <div className="pipe-name">
            <h2>{view.folder ? "Accept a local branch" : "Pull request"}</h2>
          </div>
          <p className="muted-copy">
            {view.folder
              ? "When Closeout accepts the change, review the result and add it to the original folder as a new branch."
              : "Closeout must accept this commit. Required checks and approval rules still apply before merging."}
          </p>
        </section>
      )}
    </div>
  );
}
function Check({
  check: c,
  location,
  verdict,
}: {
  check: CheckView;
  location: ReturnType<typeof commandLocation>;
  verdict?: { runs: boolean; reason?: string } | undefined;
}) {
  const active = verdict?.runs !== false;
  const facts = [
    ["ID", c.id],
    ["Source", c.file],
    ["Kind", c.kind],
    ["Requires", c.after?.join(", ")],
    ["Skipped by profile", c.skippedBy.join(", ")],
    ["Added by profile", c.addedBy.join(", ")],
    ["Command", c.command],
    ["Execution", location],
    ["Scope", c.scope],
    [
      "Independence",
      c.independence &&
        [
          c.independence.differentModel && "Different model",
          c.independence.differentSession && "Separate session",
        ]
          .filter(Boolean)
          .join(" · "),
    ],
    ["Blocks at", c.failOn && c.failOn + " or higher"],
    ["Timeout", c.timeoutSeconds && c.timeoutSeconds + " s"],
    ["Failed attempts", c.attempts],
    ["Applies to", c.paths?.join(", ") || "Every change"],
    ["Excludes", c.except?.join(", ")],
    ["From", c.minChangedLines !== undefined ? c.minChangedLines + " changed lines" : null],
    [
      "Plugin",
      c.plugin && [c.plugin.id, c.plugin.label, c.plugin.version].filter(Boolean).join(" · "),
    ],
  ];
  const seconds = c.timeoutSeconds;
  const duration =
    seconds && seconds % 60 === 0 ? seconds / 60 + " min" : seconds ? seconds + " s" : "";
  return (
    <details
      className={"check-row" + (active ? "" : " skipped")}
      data-check={c.id}
      data-active={active}
      data-preview={verdict ? c.id : undefined}
    >
      <summary>
        <div className="check-heading">
          <b>{Object.hasOwn(checkLabels, c.id) ? checkLabels[c.id] : c.id}</b>
          {location === "Pull request CI" && <span className="chip">CI</span>}
          {c.fast && <span className="chip">Fast</span>}
          {c.optional && <Badge variant="neutral">Optional</Badge>}
          {c.plugin?.hold && <Badge>Holds work</Badge>}
          {!!c.after?.length && <span className="chip">After {c.after.join(", ")}</span>}
          <span className="run-context">
            {!active ? "Outside scope" : c.failOn ? "Gate " + c.failOn : duration}
          </span>
        </div>
        <div className={"check-short" + (c.executable ? " mono" : "")}>
          {verdict?.reason || c.plugin?.label || c.command || c.kind}
        </div>
        <ChevronRight className="row-chevron" size={15} />
      </summary>
      <div className="check-details">
        {c.plugin?.hold && <p>{c.plugin.hold}</p>}
        <dl className="ws-facts">
          {facts.map(([label, value]) =>
            value != null && value !== "" ? (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ) : null,
          )}
        </dl>
      </div>
    </details>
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
      <h2>
        Which checks would run?
        <SettingsHelp
          label="check preview"
          text="File paths have no line counts, so max_lines and minChangedLines aren't checked. Paws uses the first matching routing rule. Select that rule to preview its profile."
        />
      </h2>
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
      <p className="ds-hint">This preview skips checks that need line counts.</p>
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
          </>
        )}
      </div>
    </section>
  );
}
