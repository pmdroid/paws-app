import { useEffect, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, FolderGit2, GitBranch, Plug, Server, Monitor } from "lucide-react";
import { AGENTS_API_PATH, type InstalledAgent, type InstalledAgentsResponse } from "../agents";
import type { SetupResponse } from "../contract";
import { journalCaught } from "../journal";
import { initializeCodeHostRepositories } from "./code-host-repositories";
import { readCsrfToken } from "./csrf";
import { type LocalFolder, LOCAL_FOLDERS_API_PATH } from "./local-folders";
import { runningCodeHost } from "./running-code-host";
import { routeHref, pluginHref } from "./route";
import { Button } from "./ui/button";
import { RunnerSetup } from "./onboarding-runner";
import { ProjectRoutes } from "./project-routes";
import { HostedPolicy, LocalProject } from "./project-folder";
import { ProjectIntake } from "./project-intake";

type Work = {
  canStart: boolean;
  reason: string | null;
  local?: { folders: LocalFolder[]; missing: string[]; refusal?: string | null };
};
type Summary = {
  repositories: string[];
  folders: LocalFolder[];
  setup: SetupResponse;
  work?: Work;
  agents?: InstalledAgentsResponse;
  allowance?: { inUse: number; limit: number; grantEndsAt: number | null };
};

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(path, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Paws could not load project access.");
  return (await response.json()) as T;
}

async function loadSummary(admin: boolean, signal: AbortSignal): Promise<Summary> {
  const optional = async <T,>(path: string) => {
    try {
      return await read<T>(path, signal);
    } catch (error) {
      if (!signal.aborted) journalCaught(error, "projects.optional", null);
      return undefined;
    }
  };
  const [setup, targets, work, agents, vms] = await Promise.all([
    read<SetupResponse>("/api/setup", signal),
    read<{ repositories: string[] }>("/api/repositories", signal),
    optional<Work>("/api/work"),
    optional<InstalledAgentsResponse>(AGENTS_API_PATH),
    optional<{ allowance: Summary["allowance"] }>("/api/runners/issue-vms"),
  ]);
  const folders =
    admin && setup.role === "admin" && setup.local
      ? (work?.local ?? (await read<{ folders: LocalFolder[] }>(LOCAL_FOLDERS_API_PATH, signal)))
          .folders
      : [];
  return {
    repositories: targets.repositories,
    folders,
    setup,
    work,
    agents,
    allowance: vms?.allowance,
  };
}

export function ProjectsPage({ admin }: { admin: boolean }) {
  const [state, set] = useState<Summary>();
  const [error, fail] = useState(false);
  const [version, reload] = useState(0);
  const [adding, add] = useState(false);
  const [focus, select] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15000);
    const refresh = (event: Event) => {
      const repo = (event as CustomEvent<{ repository?: string }>).detail?.repository;
      if (repo) select(repo);
      add(false);
      reload((previous) => previous + 1);
    };
    document.addEventListener("paws:repositories-changed", refresh);
    void loadSummary(admin, AbortSignal.any([controller.signal, timeout]))
      .then((result) => {
        if (!controller.signal.aborted) {
          set(result);
          fail(false);
        }
      })
      .catch((caught) => {
        if (controller.signal.aborted) return;
        journalCaught(caught, "projects.summary", null);
        fail(true);
      });
    return () => {
      controller.abort();
      document.removeEventListener("paws:repositories-changed", refresh);
    };
  }, [admin, version]);
  useEffect(() => {
    title.current?.focus({ preventScroll: true });
  }, [adding]);
  if (error)
    return (
      <section role="alert">
        Paws couldn’t load your projects.{" "}
        <Button
          onClick={() => {
            fail(false);
            set(undefined);
            reload(version + 1);
          }}
        >
          Retry
        </Button>
      </section>
    );
  if (!state) return <p role="status">Loading projects…</p>;
  const { repositories, folders, setup } = state;
  const edit = admin && setup.role === "admin";
  const empty = !repositories.length && !folders.length;
  const start = (
    <Button className="project-primary" onClick={() => add(true)}>
      ＋ Add project
    </Button>
  );
  const host = runningCodeHost()?.guide;
  const source = setup.local
    ? "Choose a local Git folder"
    : "Connect a " + (host?.label ?? "code host") + " repository";
  return (
    <div className="project-main">
      {adding && edit ? (
        <section className="project-form">
          <h1 tabIndex={-1} ref={title}>
            Add project
          </h1>
          <AddProject
            agents={state.agents?.agents ?? []}
            local={setup.local === true}
            cancel={() => add(false)}
          />
        </section>
      ) : (
        <>
          <div className="project-header">
            <h1 className="sr-only" tabIndex={-1} ref={title}>
              Projects
            </h1>
            {edit &&
              (empty ? (
                <span className="project-success">
                  <CheckCircle2 size={15} />
                  Setup complete
                </span>
              ) : (
                start
              ))}
          </div>
          {empty ? (
            <section className="project-empty">
              <div className="project-copy">
                <h2>No projects yet</h2>
                <p>
                  {edit
                    ? "Your workspace is ready. " + source + " when you want to start work."
                    : "Your workspace admin can add a project or give you access to an existing one."}
                </p>
                {edit && start}
              </div>
              <div className="project-art" aria-hidden="true" />
            </section>
          ) : (
            <div className="project-list">
              {folders.map((folder) => (
                <div key={folder.id}>
                  <Row
                    icon={<FolderGit2 size={18} />}
                    title={folder.name}
                    detail={folder.branch + " · Local folder"}
                  >
                    {edit && (
                      <Button
                        variant="ghost"
                        aria-expanded={focus === folder.id}
                        onClick={() => select(focus === folder.id ? "" : folder.id)}
                      >
                        Issue routing
                      </Button>
                    )}
                  </Row>
                  {edit && focus === folder.id && <ProjectRoutes repository={folder.id} />}
                </div>
              ))}
              {repositories.map((repository) => (
                <div key={repository}>
                  <Row
                    icon={<GitBranch size={18} />}
                    title={repository}
                    detail={host?.label ?? "Repository"}
                  >
                    <a href={routeHref({ view: "repositories", id: repository })}>View checks</a>
                    {edit && (
                      <Button
                        variant="ghost"
                        aria-expanded={focus === repository}
                        onClick={() => select(focus === repository ? "" : repository)}
                      >
                        Configure
                      </Button>
                    )}
                  </Row>
                  {edit && focus === repository && (
                    <>
                      <HostedPolicy repository={repository} agents={state.agents?.agents ?? []} />
                      <ProjectRoutes repository={repository} />
                      <ProjectIntake repository={repository} />
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
          <Workspace summary={state} admin={edit} refresh={() => reload(version + 1)} />
        </>
      )}
    </div>
  );
}

function Row({
  icon,
  title,
  detail,
  children,
}: {
  icon: ReactNode;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <div className="project-row">
      {icon}
      <div>
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      {children}
    </div>
  );
}

function Workspace({
  summary,
  admin,
  refresh,
}: {
  summary: Summary;
  admin: boolean;
  refresh: () => void;
}) {
  const { setup, work, agents, allowance } = summary;
  const [showRunner, configure] = useState(false);
  const needsAccount =
    !setup.agent || !!setup.accountNeeds?.length || !!work?.local?.missing?.includes("agent");
  const needsPlugin = setup.plugins?.agent === "missing" || !agents?.agents.length;
  const pendingRestart = setup.plugins?.agent === "restart";
  const runner = setup.issueVms && !work?.local?.missing?.includes("machine");
  const host = runningCodeHost()?.guide;
  const agentNames = agents?.agents.map((agent) => agent.label).join(", ");
  return (
    <section className="project-workspace" aria-label="Workspace">
      <h2>Workspace</h2>
      <Row
        icon={<Monitor size={18} />}
        title="Workflow"
        detail={setup.local ? "Local · Personal" : (host?.label ?? "Dashboard") + " · Team"}
      >
        {work?.canStart && (
          <span className="project-success">
            <CheckCircle2 size={15} />
            Configured
          </span>
        )}
      </Row>
      <Row
        icon={<Plug size={18} />}
        title="Agent plugins"
        detail={agents ? agentNames || "None installed" : "Unavailable"}
      >
        {admin && <a href={routeHref({ view: "workspace", page: "plugins" })}>Manage</a>}
      </Row>
      <Row
        icon={<Server size={18} />}
        title="Default runner"
        detail={
          runner ? "Configured" : admin ? "Set up later" : "An admin needs to set up a runner."
        }
      >
        {admin && (
          <Button
            variant="ghost"
            className="project-runner-button"
            aria-expanded={showRunner}
            onClick={() => configure(!showRunner)}
          >
            {showRunner ? "Close" : runner ? "Manage" : "Set up"}
          </Button>
        )}
      </Row>
      {admin && showRunner && (
        <section aria-label="Runner setup" className="project-runner">
          <RunnerSetup />
          <a href={routeHref({ view: "workspace", page: "virtual-machines" })}>
            Virtual machines and limits
          </a>
        </section>
      )}
      {(!work?.canStart ||
        work.local?.refusal ||
        needsAccount ||
        needsPlugin ||
        pendingRestart ||
        !runner ||
        !setup.issueVmAllowance ||
        !allowance ||
        allowance.limit === 0 ||
        allowance.inUse >= allowance.limit) && (
        <details className="project-needs">
          <summary>Before starting work</summary>
          {!work?.canStart && <p>{work?.reason || "Task eligibility is unavailable."}</p>}
          {work?.local?.refusal && <p>{work.local.refusal}</p>}
          {!runner && (
            <p>
              {admin
                ? "Choose a runner before running a task. You can save work for later."
                : "Ask an admin to connect a runner before running a task."}
            </p>
          )}
          {pendingRestart ? (
            <p>
              {admin
                ? "Restart Paws to activate the agent plugin."
                : "An admin needs to restart Paws to activate the agent plugin."}
            </p>
          ) : (
            needsPlugin && (
              <p>
                {admin
                  ? "Install an agent plugin and activate it in Workspace settings."
                  : "Ask an admin to activate an agent plugin."}
              </p>
            )
          )}
          {needsAccount && !setup.workspacePays ? (
            <p>
              {setup.accountNeeds?.map(({ agent, state }) => (
                <span key={agent}>
                  {agents?.agents.find((installed) => installed.id === agent)?.label ?? agent} ·{" "}
                  {state === "wrong_type" ? "wrong account type" : state}.{" "}
                </span>
              ))}
              Sign in to the agent your project uses in{" "}
              <a href={routeHref({ view: "settings", page: "agent-accounts" })}>My settings</a>.
            </p>
          ) : (
            setup.workspacePays && (
              <p>
                {needsAccount
                  ? "The workspace pays for agent usage. An admin needs to connect the workspace account."
                  : "Your workspace supplies agent accounts."}
              </p>
            )
          )}
          {setup.issueVmAllowance === false && !!allowance?.limit && (
            <p>VM access is unavailable. Ask a workspace admin to check runner permissions.</p>
          )}
          {!allowance ? (
            <p>VM allowance is unavailable.</p>
          ) : !allowance.limit ? (
            <p>
              {admin
                ? "Set your VM allowance before using cloud runners."
                : "Ask an admin to assign a VM allowance."}
            </p>
          ) : (
            <p>
              {allowance.inUse} of {allowance.limit} VM slots in use.
              {allowance.inUse >= allowance.limit ? " New work will wait for a free slot." : ""}
              {allowance.grantEndsAt !== null
                ? " Grant ends " + new Date(allowance.grantEndsAt).toLocaleString() + "."
                : ""}
            </p>
          )}
          <Button variant="outline" onClick={refresh}>
            Recheck
          </Button>
        </details>
      )}
    </section>
  );
}

function AddProject({
  local,
  cancel,
  agents,
}: {
  local: boolean;
  cancel: () => void;
  agents: InstalledAgent[];
}) {
  const [folder, choose] = useState(local);
  const guide = runningCodeHost()?.guide;
  const remote = guide?.app !== undefined;
  return (
    <>
      <p>
        {folder
          ? "Connect a local Git folder to this workspace."
          : "Connect a repository to this workspace."}
      </p>
      {local && remote && (
        <div className="flex gap-2">
          <Button variant={folder ? "default" : "outline"} onClick={() => choose(true)}>
            Local folder
          </Button>
          <Button variant={folder ? "outline" : "default"} onClick={() => choose(false)}>
            {guide.label}
          </Button>
        </div>
      )}
      {folder ? (
        <LocalProject cancel={cancel} agents={agents} />
      ) : (
        <>
          {remote ? (
            <RepositoryPicker />
          ) : (
            <p>
              Install a code host in{" "}
              <a href={routeHref({ view: "workspace", page: "plugins" })}>Plugin settings</a> before
              choosing a repository.
            </p>
          )}
          <div className="project-actions">
            <Button variant="ghost" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </>
  );
}

function RepositoryPicker() {
  const root = useRef<HTMLDivElement>(null);
  const host = runningCodeHost();
  useEffect(() => {
    const node = root.current;
    if (!node || !host || host.guide.app === undefined) return;
    const { guide, localOwner } = host;
    let dispose: (() => void) | undefined;
    let left = false;
    queueMicrotask(() => {
      if (!left && guide.app !== undefined)
        dispose = initializeCodeHostRepositories(node, readCsrfToken(document), guide, localOwner);
    });
    return () => {
      left = true;
      dispose?.();
      node.replaceChildren();
    };
  }, [host]);
  return (
    <>
      <div ref={root} />
      {host && <a href={pluginHref(host.guide.id)}>Configure {host.guide.label}</a>}
    </>
  );
}

export { ProjectControls } from "./project-controls";
