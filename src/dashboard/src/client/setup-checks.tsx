import { GuideLauncher } from "./onboarding";
import { checksPath } from "./repository-path";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ChevronDown, RefreshCw } from "lucide-react";
import { type SetupResponse } from "../contract";
import { type RepositoryChecksView } from "../repository-checks";
import { ISSUE_STARTS_API_PATH, type IssueStartTracker } from "../issue-starts";
import { journalCaught } from "../journal";
import { hasProjects, localWorkspace } from "./workspace-identity";
import { settingsAreEditable, SIGN_IN_SERVICE } from "./settings-pages";
import { pluginHref, routeHref } from "./route";
import { pluginState, type PluginSummary } from "./plugin-state";
import type { PluginSettingsListing } from "./plugin-list";
import { runningCodeHost } from "./running-code-host";
import { addLocalFolder, listFolders, type LocalFolder } from "./local-folders";
import type { FolderList } from "./folder-picker";
import { Button } from "./ui/button";
import { SettingsRow as Row, SettingsSection as Section, StatusGlyph } from "./ui/design";
import { ISSUE_START_PANEL, NEW_WORK_PANEL } from "./work-panel";
import type { ViewStatus } from "./issue-tracker";

type SetupData = {
  setup: SetupResponse;
  directory: { repositories: string[]; folders?: LocalFolder[] };
  plugins: PluginSettingsListing | null;
  projects: {
    tracker: string;
    trackerLabel: string;
    projects: { repositories: string[] }[];
  } | null;
  trackers: IssueStartTracker[];
  policies: { id: string; name: string; ready: boolean; detail: string }[];
};
async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not check setup. Try again.");
  return (await response.json()) as T;
}
async function load(signal: AbortSignal, admin: boolean): Promise<SetupData> {
  const local = localWorkspace();
  const [setup, directory, plugins, projects, intake] = await Promise.all([
    read<SetupResponse>("/api/setup", signal),
    admin
      ? read<SetupData["directory"]>("/api/repositories", signal)
      : { repositories: [], folders: [] },
    admin ? read<PluginSettingsListing>("/api/settings/plugins", signal) : null,
    admin && hasProjects()
      ? read<SetupData["projects"]>("/api/settings/plugins/projects", signal)
      : null,
    local ? null : read<{ trackers?: IssueStartTracker[] }>(ISSUE_STARTS_API_PATH, signal),
  ]);
  const policies: SetupData["policies"] = [];
  const folders = directory.folders ?? [];
  for (let start = 0; start < folders.length; start += 4) {
    signal.throwIfAborted();
    policies.push(
      ...(await Promise.all(
        folders.slice(start, start + 4).map(async ({ id, name }) => {
          try {
            const view = await read<RepositoryChecksView>(checksPath(id) + "?policy=1", signal);
            const ready =
              !!view.mainCommit && !view.error && !view.checks.some((check) => check.plugin?.hold);
            return {
              id,
              name,
              ready,
              detail: ready
                ? "Ready · " + view.mainCommit.slice(0, 7)
                : (view.error ?? "Review policy"),
            };
          } catch (error) {
            if (!signal.aborted) journalCaught(error, "onboarding.folder", null);
            return { id, name, ready: false, detail: "Check the committed .agents/paws.yaml" };
          }
        }),
      )),
    );
  }
  return { setup, directory, plugins, projects, trackers: intake?.trackers ?? [], policies };
}

function LocalSetup({ data, refresh }: { data: SetupData; refresh: () => void }) {
  const [path, choose] = useState("");
  const [branch, setBranch] = useState("");
  const [list, show] = useState<FolderList>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  async function browse(target: string | null) {
    if (busy) return;
    wait(true);
    fail("");
    const result = await listFolders(target);
    if (result.ok) show(result.list);
    else fail(result.error);
    wait(false);
  }
  async function add() {
    if (!path.trim() || busy) return;
    wait(true);
    const result = await addLocalFolder(path.trim(), branch);
    if (result.ok) refresh();
    else fail(result.error);
    wait(false);
  }
  return (
    <>
      <Section>Local owner</Section>
      <Row
        label="Dashboard"
        hint="Only available on this computer. No workspace sign-in is needed."
      >
        <code>{location.origin}</code>
      </Row>
      {data.setup.dataFolder && (
        <Row label="Data folder" hint="Keep a backup while Paws is stopped.">
          <code>{data.setup.dataFolder}</code>
        </Row>
      )}
      <details className="ob-detail">
        <summary>
          Host requirements
          <ChevronDown size={14} />
        </summary>
        <p>
          Use a Linux machine with virtualization enabled, a working Git checkout and enough disk
          space for an issue VM.
        </p>
      </details>
      <Section>Folders on this computer</Section>
      <p className="muted-copy">
        Paws works on a private copy of committed files. Accepting a code change adds a new branch
        to your folder.
      </p>
      {data.policies.map((p) => (
        <Row key={p.id} label={p.name} hint={p.detail}>
          <a className="ws-link" href={routeHref({ view: "repositories", id: p.id })}>
            View policy <ArrowRight size={14} />
          </a>
        </Row>
      ))}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <Row
          label="Folder with a Git repository"
          controlId="setup-path"
          hint="Choose a folder with a committed .agents/paws.yaml."
        >
          <input
            id="setup-path"
            required
            autoComplete="off"
            value={path}
            disabled={busy}
            onChange={(e) => choose(e.target.value)}
          />
          <Button variant="neutral" type="button" disabled={busy} onClick={() => void browse(null)}>
            Browse
          </Button>
        </Row>
        {list && (
          <section aria-label="Browse folders" className="ob-folders">
            <code>{list.folder.name}</code>
            {list.parent !== null && (
              <button disabled={busy} type="button" onClick={() => void browse(list.parent)}>
                Parent folder
              </button>
            )}
            {list.folders.map((f) => (
              <button
                type="button"
                key={f.path}
                disabled={busy || !f.open}
                onClick={() => void browse(f.path)}
              >
                {f.name}
                {f.git ? " · Git" : ""}
              </button>
            ))}
            {list.more && <p>Enter a full path to choose a folder outside this list.</p>}
            {list.folder.refusal && <p>{list.folder.refusal}</p>}
            <Button
              type="button"
              disabled={busy || !list.folder.git || list.folder.added || !!list.folder.refusal}
              onClick={() => {
                choose(list.folder.path);
                show(undefined);
              }}
            >
              Choose this folder
            </Button>
            <Button type="button" variant="neutral" onClick={() => show(undefined)}>
              Cancel
            </Button>
          </section>
        )}
        <Row label="Branch" controlId="setup-branch" hint="Leave empty to use the current branch.">
          <input
            id="setup-branch"
            disabled={busy}
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
          />
        </Row>
        <Row label="Git folder">
          <Button variant="neutral" disabled={busy || !path.trim()} type="submit">
            Add folder
          </Button>
        </Row>
        {error && <p role="alert">{error}</p>}
      </form>
    </>
  );
}
type Step = { id: string; title: string; complete: boolean; detail: string; body: ReactNode };
const workspace = (
  page: "plugins" | "members" | "virtual-machines" | "required-accounts" | "overview",
) => routeHref({ view: "workspace", page });
const work = routeHref({ view: "issues", id: null });
function jump(href: string, title: string) {
  return (
    <a className="ws-link" href={href}>
      {title}
      <ArrowRight size={14} />
    </a>
  );
}
function steps(data: SetupData, admin: boolean, refresh: () => void): Step[] {
  const { setup, projects, trackers, directory, plugins } = data;
  const local = localWorkspace();
  const registry = plugins?.entries ?? [];
  const active = (p: PluginSummary) => pluginState(p, plugins?.switches).works;
  const host = runningCodeHost()?.guide;
  const agents = registry.filter((p) => p.id.startsWith("agent-provider:"));
  const sources = registry.filter((p) => p.id.startsWith("issue-provider:"));
  const payer = setup.workspacePays;
  const place = setup.plugins?.place;
  const placeAction =
    place === "restart"
      ? "Restart Paws"
      : place === "missing"
        ? "Install a VM provider"
        : "Configure machines";
  const missing = setup.plugins?.agent;
  const accountLink = routeHref({ view: "settings", page: "agent-accounts" });
  const registered =
    !!setup.agent && !setup.accountNeeds?.length && (!missing || missing === "ready");
  const result: Step[] = [];
  if (local)
    result.push({
      id: "start",
      title: "This computer",
      complete: data.policies.some((p) => p.ready),
      detail: "Repository ready",
      body: <LocalSetup data={data} refresh={refresh} />,
    });
  else {
    result.push({
      id: "start",
      title: projects ? "Connect " + projects.trackerLabel : "Sign in with " + SIGN_IN_SERVICE,
      complete: true,
      detail: projects ? "Connected" : "Signed in",
      body: (
        <>
          <Section>Workspace access</Section>
          <Row label="Signed in with" hint={admin ? "Workspace administrator" : "Workspace member"}>
            {SIGN_IN_SERVICE}
          </Row>
          {projects && (
            <Row
              label={projects.trackerLabel}
              hint="Review authorization, webhooks and session updates."
            >
              {jump(pluginHref(projects.tracker), "Tracker settings")}
            </Row>
          )}
          {admin
            ? jump(workspace("members"), "Members and invitations")
            : jump(routeHref({ view: "settings", page: "connections" }), "Your connections")}
        </>
      ),
    });
    if (admin) {
      result.push({
        id: "app",
        title: "Connect the " + (host?.label ?? "code host") + " App",
        complete: setup.codeHost,
        detail: "Connected",
        body: (
          <>
            <Section>Code host</Section>
            <Row
              label={host?.label ?? "Code host"}
              hint={
                setup.plugins?.codeHost === "restart"
                  ? "Restart Paws to activate the package."
                  : "Install the app and grant access to selected repositories."
              }
            >
              {host && setup.plugins?.codeHost !== "restart"
                ? jump(pluginHref(host.id), "Manage connection")
                : jump(workspace("plugins"), "Open plugins")}
            </Row>
            {sources.map((p) => (
              <Row key={p.id} label={p.label} hint={pluginState(p, plugins?.switches).label}>
                {jump(pluginHref(p.id), "Review tracker")}
              </Row>
            ))}
          </>
        ),
      });
      result.push({
        id: "repositories",
        title: "Choose repositories",
        complete: setup.codeHost && directory.repositories.length > 0,
        detail: directory.repositories.length + " selected",
        body: (
          <>
            <Section>Repository access</Section>
            {host && (
              <Row
                label={host.label}
                hint={
                  projects
                    ? "Map repositories to the teams that can use them."
                    : "Choose the repositories Paws can read."
                }
              >
                {jump(pluginHref(host.id), "Edit access")}
              </Row>
            )}
            {sources.filter(active).map((p) => (
              <Row
                key={p.id}
                label={p.label}
                hint="Review how issues reach Paws, labels and repository settings."
              >
                {jump(pluginHref(p.id), "Configure intake")}
              </Row>
            ))}
            {directory.repositories.map((name) => (
              <Row key={name} label={name}>
                {jump(routeHref({ view: "repositories", id: name }), "Inspect checks")}
              </Row>
            ))}
            {projects && jump(routeHref({ view: "projects", id: null }), "Project settings")}
          </>
        ),
      });
    }
  }
  if (admin)
    result.push({
      id: "machines",
      title: "Set up issue VMs",
      complete: setup.issueVms,
      detail: "Capacity available",
      body: (
        <>
          <Section>Machines</Section>
          <Row
            label="Issue VMs"
            hint={
              !setup.issueVmAllowance
                ? "Set an allowance to run work."
                : local
                  ? "Prepare your host and check that an issue VM can start."
                  : "Choose providers, capacity, limits and network settings."
            }
          >
            {jump(
              place === "restart" || place === "missing"
                ? workspace("plugins")
                : workspace("virtual-machines"),
              placeAction,
            )}
          </Row>
          <Row label="Readiness">
            {setup.issueVms ? "Capacity available" : "Waiting for capacity"}
          </Row>
        </>
      ),
    });
  if (admin || !payer)
    result.push({
      id: "agents",
      title: payer ? "Workspace keys" : "Agent accounts",
      complete: registered,
      detail: payer ? "Workspace pays" : "Connected",
      body: (
        <>
          <Section>{payer ? "Workspace keys" : "Agent accounts"}</Section>
          {admin && !local && (
            <Row
              label="Payment"
              hint={
                payer
                  ? "The workspace pays for agent work."
                  : "Each member connects a personal account."
              }
            >
              {jump(workspace("required-accounts"), "Accounts & payment")}
            </Row>
          )}
          {admin && (
            <Row
              label="Coding agents"
              hint="Install each coding agent with a compatible provider. Each repository selects its agents in .agents/paws.yaml."
            >
              {jump(
                workspace("plugins") + (missing === "missing" ? "#packages" : ""),
                missing === "restart" ? "Restart Paws" : "Manage plugins",
              )}
            </Row>
          )}
          {agents.map((p) => (
            <Row key={p.id} label={p.label} hint={pluginState(p, plugins?.switches).label}>
              {jump(pluginHref(p.id), "Agent and provider")}
            </Row>
          ))}
          {setup.accountNeeds?.map((n) => (
            <Row key={n.agent} label={n.agent}>
              {n.state === "expired"
                ? "Sign in again"
                : n.state === "wrong_type"
                  ? "Change sign-in method"
                  : "Sign-in required"}
            </Row>
          ))}
          {!payer &&
            (missing && missing !== "ready" && !admin ? (
              <p>Waiting for an admin to set up a coding agent.</p>
            ) : (
              jump(
                accountLink,
                registered ? "Review your agent accounts" : "Connect your agent account",
              )
            ))}
        </>
      ),
    });
  const ready = result.every((s) => s.complete) && setup.issueVms;
  result.push({
    id: "work",
    title: projects ? "Delegate a " + projects.trackerLabel + " issue" : "New work",
    complete: setup.delegated,
    detail: "Work started",
    body: (
      <>
        <Section>First task</Section>
        {setup.delegated ? (
          jump(work, "View issues")
        ) : !ready ? (
          <p role="status">
            {!admin && !setup.issueVms
              ? "Waiting for an admin to provide capacity."
              : "Finish the remaining setup steps before starting work."}
          </p>
        ) : (
          <>
            <Row label="Create an issue" hint="Describe the change and choose a repository.">
              {jump(work + "#" + NEW_WORK_PANEL, "New work")}
            </Row>
            {trackers.map((t) => (
              <Row key={t.source} label={t.label} hint={t.hint + " " + t.example}>
                {jump(work + "#" + ISSUE_START_PANEL, "Start from an issue")}
              </Row>
            ))}
          </>
        )}
      </>
    ),
  });
  return result;
}

export function Onboarding({ summary }: { summary: (value: ViewStatus | null) => void }) {
  const admin = settingsAreEditable();
  const [data, show] = useState<SetupData>();
  const [error, fail] = useState("");
  const [version, retry] = useState(0);
  const [selected, select] = useState(location.hash.slice(1));
  const [mobile, toggle] = useState(false);
  const refresh = () => retry((v) => v + 1);
  useEffect(() => {
    const abort = new AbortController();
    fail("");
    show(undefined);
    if (admin || !localWorkspace())
      void load(abort.signal, admin)
        .then((value) => {
          if (!abort.signal.aborted) show(value);
        })
        .catch((reason) => {
          if (abort.signal.aborted) return;
          journalCaught(reason, "onboarding.load", null);
          fail("Could not check setup. Try again.");
        });
    const back = () => select(location.hash.slice(1));
    window.addEventListener("hashchange", back);
    return () => {
      abort.abort();
      window.removeEventListener("hashchange", back);
    };
  }, [admin, version]);
  const sequence = data ? steps(data, admin, refresh) : [];
  const count = sequence.filter((s) => s.complete).length;
  const index = sequence.findIndex((s) => s.id === selected);
  const next = sequence.findIndex((s) => !s.complete);
  const current = index >= 0 ? index : next < 0 ? sequence.length - 1 : next;
  const active = sequence[current];
  const done = next < 0 && !!data;
  const mode = localWorkspace()
    ? "Local"
    : (data?.projects?.trackerLabel ?? codeHostLabelForSetup());
  useEffect(() => {
    summary(
      !admin && localWorkspace()
        ? { tone: "mute", label: "Owner only" }
        : error
          ? { tone: "warn", label: "Setup unavailable" }
          : !data
            ? { tone: "mute", label: "Checking setup" }
            : done
              ? { tone: "ok", label: "Setup complete" }
              : { tone: "accent", label: "Step " + (current + 1) + " of " + sequence.length },
    );
    return () => summary(null);
  }, [admin, data, done, current, error, sequence.length, summary]);
  if (!admin && localWorkspace())
    return (
      <p className="ob-owner-only">Local Paws is only available to the owner of this computer.</p>
    );
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        <Button type="button" onClick={refresh}>
          Retry
        </Button>
      </div>
    );
  if (!active) return <p role="status">Checking setup…</p>;
  const visit = (id: string) => {
    toggle(false);
    location.hash = id;
    select(id);
  };
  return (
    <div className="ob-flow">
      <h1 className="sr-only">Onboarding</h1>
      <div className="ob-track">
        <a
          className="ob-back"
          href={admin ? workspace("overview") : routeHref({ view: "settings" })}
        >
          <ArrowLeft size={14} />
          {admin ? "Workspace settings" : "My settings"}
        </a>
        <div className="ob-track-title">
          <b>
            {mode}
            {admin ? " setup" : " · Member"}
          </b>
          <span>
            {count} of {sequence.length}
          </span>
        </div>
        <div
          className="ob-meter"
          aria-label="Completed steps"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={sequence.length}
          aria-valuenow={count}
        >
          {sequence.map((s) => (
            <span key={s.id} data-done={s.complete} />
          ))}
        </div>
        <button
          type="button"
          className="ob-mobile-step"
          aria-expanded={mobile}
          onClick={() => toggle(!mobile)}
        >
          Step {current + 1} of {sequence.length} · {active.title}
          <ChevronDown size={14} />
        </button>
        <nav className="ob-steps" data-open={mobile} aria-label="Setup steps">
          <ol role="list">
            {sequence.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  className="ob-nav-step"
                  onClick={() => visit(s.id)}
                  aria-current={s === active ? "step" : undefined}
                >
                  <StatusGlyph
                    state={s.complete ? "completed" : s === active ? "awaiting_input" : "queued"}
                    glyphOnly
                  />
                  <span>
                    {s.title}
                    {s.complete && <small>{s.detail}</small>}
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </nav>
        <GuideLauncher />
        <button type="button" className="ob-back ob-restart" onClick={refresh}>
          <RefreshCw size={13} />
          Recheck setup
        </button>
      </div>
      <div className="ob-current settings-page" key={active.id}>
        <div className="ob-forms ws-layout no-side" data-design-primitive="">
          <div className="settings-body">
            {active.body}
            <div className="ob-footer">
              {current > 0 && (
                <Button variant="neutral" onClick={() => visit(sequence[current - 1]!.id)}>
                  <ArrowLeft size={14} />
                  Back
                </Button>
              )}
              {current + 1 < sequence.length ? (
                <Button
                  disabled={!active.complete}
                  onClick={() => visit(sequence[current + 1]!.id)}
                >
                  Continue <ArrowRight size={14} />
                </Button>
              ) : (
                jump(routeHref({ view: "overview" }), "Inbox")
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
function codeHostLabelForSetup() {
  return runningCodeHost()?.guide.label ?? "Workspace";
}
