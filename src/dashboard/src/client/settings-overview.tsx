import { useEffect, useState } from "react";
import {
  ArrowRight,
  Boxes,
  Briefcase,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Info,
  KeyRound,
  ListChecks,
  TriangleAlert,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { SetupResponse } from "../contract";
import type { ViewStatus } from "./issue-tracker";
import { journalCaught } from "../journal";
import { pluginState } from "./plugin-state";
import type { PluginSettingsListing } from "./plugin-list";
import { routeHref, type Route } from "./route";
import { codeHostLabel } from "./running-code-host";
import { settingsAreEditable, type WorkspacePage } from "./settings-pages";
import { typing } from "./shortcuts";
import { renderMarkup } from "./theme";
import { SettingsSection } from "./ui/design";
import { Button } from "./ui/button";
import { workspaceName, workspaceReader } from "./workspace";
import { hasProjects, localWorkspace } from "./workspace-identity";
import type { WorkspaceMemberRow } from "./workspace-members";
import { renderSetupChecklist } from "./setup-checklist";

type Summary = (status: ViewStatus | null) => void;
type Report = {
  setup: SetupResponse | null;
  projects: { trackerLabel: string; projects: { id: string }[] } | null;
  repositories: { repositories: string[]; folders?: unknown[] } | null;
  members: { members: WorkspaceMemberRow[] } | null;
  plugins: PluginSettingsListing | null;
};
async function report(signal: AbortSignal): Promise<Report> {
  async function read<T>(path: string, enabled = true): Promise<T | null> {
    if (!enabled) return null;
    try {
      const response = await fetch(path, { cache: "no-store", signal });
      if (!response.ok) throw new Error("Request failed (" + response.status + ")");
      return (await response.json()) as T;
    } catch (error) {
      if (!signal.aborted) journalCaught(error, "workspace.summary", null);
      return null;
    }
  }
  const [setup, projects, repositories, members, plugins] = await Promise.all([
    read<SetupResponse>("/api/setup"),
    read<NonNullable<Report["projects"]>>("/api/settings/plugins/projects", hasProjects()),
    read<NonNullable<Report["repositories"]>>("/api/repositories"),
    read<NonNullable<Report["members"]>>("/api/workspaces/members", !localWorkspace()),
    read<PluginSettingsListing>("/api/settings/plugins"),
  ]);
  return { setup, projects, repositories, members, plugins };
}
function Row({
  page,
  icon: Icon,
  title,
  hint,
  status,
  tone = "ok",
}: {
  page: WorkspacePage | "projects";
  icon: LucideIcon;
  title: string;
  hint: string;
  status: string | undefined;
  tone?: ViewStatus["tone"];
}) {
  const target: Route =
    page === "projects" ? { view: "projects", id: null } : { view: "workspace", page };
  const state = status ? tone : "warn";
  const Glyph = state === "ok" ? CheckCircle2 : state === "warn" ? TriangleAlert : Info;
  return (
    <a className="item-link" data-overview-link={page} href={routeHref(target)}>
      <Icon size={17} />
      <span>
        <b>{title}</b>
        <small className="ds-hint">{hint}</small>
      </span>
      <span className="item-extra">
        <span className={"flag " + state}>
          <Glyph size={14} />
          {status ?? "Unavailable"}
        </span>
      </span>
      <ChevronRight size={15} />
    </a>
  );
}
function WorkspaceOverview({ setupPage, summary }: { setupPage: boolean; summary: Summary }) {
  const [version, refresh] = useState(0);
  const [data, show] = useState<Report>();
  const local = localWorkspace();
  const mode = local ? "Local" : (data?.projects?.trackerLabel ?? codeHostLabel() ?? "Hosted");
  const setup = data?.setup;
  const checklist = setup ? renderSetupChecklist(setup) : "";
  const complete = !!setup && !checklist;
  useEffect(() => {
    const abort = new AbortController();
    show(undefined);
    if (settingsAreEditable())
      void report(abort.signal).then((value) => {
        if (!abort.signal.aborted && settingsAreEditable()) show(value);
      });
    return () => abort.abort();
  }, [version]);
  useEffect(() => {
    summary({
      tone: !data ? "mute" : complete ? "ok" : "warn",
      label: !data
        ? "Checking setup"
        : !setup
          ? "Setup unavailable"
          : complete
            ? "Setup complete"
            : "Setup incomplete",
      detail: mode,
    });
    return () => summary(null);
  }, [complete, data, mode, setup, summary]);
  useEffect(() => {
    const move = (e: KeyboardEvent) => {
      if (
        !["j", "k"].includes(e.key) ||
        e.defaultPrevented ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        typing(e.target) ||
        document.querySelector('[role="dialog"]')
      )
        return;
      const links = [
        ...document.querySelectorAll<HTMLElement>("#settings-overview [data-overview-link]"),
      ];
      const index = links.indexOf(document.activeElement as HTMLElement);
      const next = links[Math.max(0, Math.min(links.length - 1, index + (e.key === "j" ? 1 : -1)))];
      if (next) {
        e.preventDefault();
        next.focus();
      }
    };
    document.addEventListener("keydown", move);
    return () => document.removeEventListener("keydown", move);
  }, []);
  if (!data) return <p role="status">Checking workspace…</p>;
  const { projects, repositories, plugins, members } = data;
  const active = members?.members.filter((m) => m.active && !m.revokedAt).length;
  const enabled = plugins?.entries.filter(
    (p) => plugins.switches?.entries.find((s) => s.id === p.id)?.enabled !== false,
  );
  const running = enabled?.filter((p) => pluginState(p, plugins?.switches).works).length;
  const attention = enabled?.some((p) => p.state === "failed" || p.state === "waiting_for_restart");
  const repoCount = repositories
    ? repositories.repositories.length + (repositories.folders?.length ?? 0)
    : "—";
  const facts = [
    ["Mode", mode],
    ["Repositories", repoCount],
    ["Enabled plugins", enabled?.length ?? "—"],
    ...(!local
      ? [["Payment", !setup ? "—" : setup.workspacePays ? "Workspace" : "Individual"]]
      : []),
  ];
  const failed =
    !setup || !repositories || !plugins || (!local && !members) || (hasProjects() && !projects);
  return (
    <div data-design-primitive="" className="workspace-home-settings">
      <div className="ws-layout">
        <div className="settings-body">
          {failed && (
            <div role="alert">
              Some workspace details could not be loaded.{" "}
              <Button type="button" variant="neutral" onClick={() => refresh((v) => v + 1)}>
                Retry
              </Button>
            </div>
          )}
          {setupPage ? (
            <>
              {checklist ? (
                <div
                  ref={(node) => {
                    if (node) renderMarkup(node, checklist);
                  }}
                />
              ) : (
                setup && (
                  <>
                    <SettingsSection>Setup complete</SettingsSection>
                    <a className="ws-link" href={routeHref({ view: "issues", id: null })}>
                      View issues <ArrowRight size={14} />
                    </a>
                  </>
                )
              )}
            </>
          ) : (
            <>
              <SettingsSection>{complete ? "Setup and access" : "Get started"}</SettingsSection>
              <Row
                page="onboarding"
                icon={ListChecks}
                title={complete ? "Onboarding" : "Continue setup"}
                hint={mode + (local ? " · Set up this computer" : " · Review setup and first task")}
                status={!setup ? undefined : complete ? "Complete" : "Needs attention"}
                tone={complete ? "ok" : "warn"}
              />
              {!local && (
                <>
                  <Row
                    page="members"
                    icon={Users}
                    title="Members"
                    hint="Workspace access and permissions"
                    status={active === undefined ? undefined : active + " active"}
                  />
                  <Row
                    page="required-accounts"
                    icon={KeyRound}
                    title="Accounts & payment"
                    hint={
                      setup?.workspacePays
                        ? "Manage shared keys"
                        : "Choose who pays and set allowed sign-in methods"
                    }
                    status={
                      !setup ? undefined : setup.workspacePays ? "Workspace pays" : "Members pay"
                    }
                    tone="accent"
                  />
                </>
              )}
            </>
          )}
          <SettingsSection>Work and infrastructure</SettingsSection>
          {hasProjects() && (
            <Row
              page="projects"
              icon={Briefcase}
              title="Projects"
              hint={mode + " timing and project limits"}
              status={
                projects
                  ? projects.projects.length +
                    (projects.projects.length === 1 ? " project" : " projects")
                  : undefined
              }
              tone="accent"
            />
          )}
          <Row
            page="plugins"
            icon={Boxes}
            title="Plugins"
            hint="Manage packages and workspace configuration"
            status={
              running === undefined
                ? undefined
                : attention
                  ? "Needs attention"
                  : running + " running"
            }
            tone={attention ? "warn" : "ok"}
          />
          <Row
            page="virtual-machines"
            icon={Cpu}
            title="Machines"
            hint="VM capacity and providers"
            status={!setup ? undefined : setup.issueVms ? "Capacity available" : "Set up capacity"}
            tone={setup?.issueVms ? "ok" : "warn"}
          />
        </div>
        <aside>
          <section>
            <h2>{local ? "Local Paws" : (workspaceName() ?? "Workspace")}</h2>
            <dl className="ws-facts">
              {facts.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section>
            <h2>Repository policy</h2>
            <p>
              Each repository defines its agents and checks in Git. Inspect the active revision
              before starting work.
            </p>
            <a className="ws-link" href={routeHref({ view: "repositories", id: null })}>
              Browse repositories <ArrowRight size={14} />
            </a>
          </section>
        </aside>
      </div>
    </div>
  );
}
export function mountWorkspaceOverview(root: HTMLElement, setupPage: boolean, summary: Summary) {
  if (!settingsAreEditable()) return;
  renderMarkup(
    root,
    <WorkspaceOverview key={workspaceReader()} setupPage={setupPage} summary={summary} />,
  );
}
