import { CircleCheck, CircleAlert, Plug, Server, Users, User, Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import { AGENTS_API_PATH, type InstalledAgentsResponse } from "../agents";
import { journalCaught } from "../journal";
import { SettingsRow } from "./ui/design";
import { Button } from "./ui/button";

type Allowance = { inUse: number; limit: number; grantEndsAt: number | null };
type Facts = { workspacePays?: boolean; issueVms?: boolean };
type Source = { label: string; linked: boolean; source: string };
type Network = {
  networkLabel: string;
  delivery: { method: string } | null;
  restart: boolean;
  routes: { verifiedAt: number | null }[];
  activeWebhook: string | null;
  problem: string | null;
};
type Review = {
  agents?: string;
  allowance?: Allowance;
  setup?: Facts;
  sources?: Source[];
  network?: Network;
  repositories?: string[];
};
type Props = {
  member: boolean;
  name: string;
  identity: string;
  workflow: string;
  provider: boolean;
  team: boolean;
};
function Row({
  label,
  detail,
  status,
  ready,
  icon: Icon,
}: {
  label: string;
  detail: string;
  status: string;
  ready?: boolean;
  icon?: typeof Server;
}) {
  return (
    <div className="guide-row">
      {Icon && <Icon size={19} aria-hidden="true" />}
      <div>
        <strong>{label}</strong>
        <small>{detail}</small>
      </div>
      <span className={ready ? "guide-success" : "guide-status"}>
        {ready && <CircleCheck size={17} aria-hidden="true" />}
        {status}
      </span>
    </div>
  );
}

function useReview(member: boolean, provider: boolean, joining = false) {
  const [attempt, retry] = useState(0);
  const [data, set] = useState<Review>({});
  useEffect(() => {
    set({});
    const controller = new AbortController();
    const read = async <T,>(path: string, add: (value: T) => Review) => {
      try {
        const result = await fetch(path, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (result.ok) {
          const next = add((await result.json()) as T);
          if (!controller.signal.aborted) set((current) => ({ ...current, ...next }));
        }
      } catch (caught) {
        if (!controller.signal.aborted) journalCaught(caught, "onboarding.review", null);
      }
    };
    if (!joining)
      void read<InstalledAgentsResponse>(AGENTS_API_PATH, ({ agents }) => ({
        agents: new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
          agents.map((a) => a.label),
        ),
      }));
    void read<Facts>("/api/setup", (setup) => ({ setup }));
    if (member) {
      if (joining)
        void read<{ repositories: string[] }>("/api/repositories", ({ repositories }) => ({
          repositories,
        }));
      else
        void read<{ sources: Source[] }>(
          "/api/settings/issue-sources/identities",
          ({ sources }) => ({
            sources,
          }),
        );
      void read<{ allowance: Allowance }>("/api/runners/issue-vms", ({ allowance }) => ({
        allowance,
      }));
    } else if (provider)
      void read<Network>("/api/settings/network-setup", (network) => ({ network }));
    return () => controller.abort();
  }, [attempt, member, provider, joining]);
  return { data, retry };
}
export function MemberAccess({ account, identity }: { account: string; identity: string }) {
  const {
    data: { repositories, setup, allowance },
  } = useReview(true, false, true);
  const slots = allowance ? Math.max(0, allowance.limit - allowance.inUse) : undefined;
  return (
    <div className="ob-current" data-design-primitive="">
      <div className="ws-layout no-side">
        <div className="settings-body">
          <SettingsRow label={account}>{identity}</SettingsRow>
          <SettingsRow
            label="Workspace role"
            help="Your admin manages integrations, projects and machine capacity."
          >
            Member
          </SettingsRow>
          <SettingsRow
            label={repositories?.length === 1 ? "Repository" : "Repositories"}
            help="Your workspace admin controls which repositories you can use."
          >
            {!repositories ? (
              "Unavailable"
            ) : repositories.length === 0 ? (
              "None available"
            ) : repositories.length === 1 ? (
              <code>{repositories[0]}</code>
            ) : (
              <details>
                <summary>{repositories.length} available</summary>
                {repositories.map((name) => (
                  <div key={name}>
                    <code>{name}</code>
                  </div>
                ))}
              </details>
            )}
          </SettingsRow>
          <SettingsRow label="Execution">
            {slots === undefined ? (
              "Unavailable"
            ) : slots === 0 ? (
              allowance?.limit ? (
                "All VM slots in use"
              ) : (
                "No VM slots assigned"
              )
            ) : (
              <span className="flag ok">
                <CircleCheck size={14} />
                {slots} VM {slots === 1 ? "slot" : "slots"} available
              </span>
            )}
          </SettingsRow>
          <SettingsRow label="Who pays" help="Your workspace admin sets this for all members.">
            {!setup ? "Unavailable" : setup.workspacePays ? "Workspace pays" : "Each member pays"}
          </SettingsRow>
        </div>
      </div>
    </div>
  );
}

export function Review({ member, name, identity, workflow, provider, team }: Props) {
  const { data, retry } = useReview(member, provider);
  const { agents, setup, allowance, sources, network } = data;
  const available = allowance && allowance.limit > allowance.inUse;
  const verified = !!network?.routes?.length && network.routes.every((r) => r.verifiedAt !== null);
  const delivery =
    network?.problem ||
    (network?.restart
      ? "Restart required"
      : network?.delivery?.method === "funnel"
        ? network.networkLabel + " Funnel"
        : network?.activeWebhook
          ? "HTTPS webhooks"
          : "Public delivery off");
  return (
    <>
      <div className="guide-checklist">
        {member ? (
          <>
            <Row icon={Users} label={name} detail={identity + " · Member"} status="Joined" ready />
            {sources?.map(({ source, label, linked }) => (
              <Row
                key={source}
                icon={Link2}
                label={label}
                detail={linked ? "Personal account linked" : "You can link it later."}
                status={linked ? "Linked" : "Skipped"}
                ready={linked}
              />
            ))}
            <Row
              icon={Plug}
              label="Coding agents"
              detail={agents === undefined ? "Unavailable" : agents || "None active"}
              status={
                !setup ? "Unavailable" : setup.workspacePays ? "Workspace pays" : "Personal account"
              }
              ready={!!setup?.workspacePays}
            />
            <Row
              icon={Server}
              label="Concurrent VMs"
              detail={
                !allowance
                  ? "Unavailable"
                  : allowance.limit === 0
                    ? "Ask an admin to give you a VM allowance."
                    : allowance.inUse + " of " + allowance.limit + " in use"
              }
              status={
                !allowance
                  ? "Unavailable"
                  : available
                    ? "Available"
                    : allowance.limit
                      ? "In use"
                      : "None assigned"
              }
              ready={!!available}
            />
          </>
        ) : (
          <>
            <Row
              label="Workspace"
              detail={
                team
                  ? window.location.host + " · Team sign-in"
                  : window.location.hostname === "127.0.0.1" ||
                      window.location.hostname === "localhost"
                    ? "Private · this computer only"
                    : window.location.host + " · Owner only"
              }
              status="Passed"
              ready
            />
            <Row label="Workflow" detail={workflow} status="Selected" ready />
            {provider && (
              <Row
                label="Event delivery"
                detail={network ? delivery : "Unavailable"}
                status={verified ? "Verified" : network?.activeWebhook ? "Pending" : "Optional"}
                ready={verified}
              />
            )}
            <Row
              label="Agent plugins"
              detail={agents === undefined ? "Unavailable" : agents || "Install later"}
              status={agents ? "Installed" : "Optional"}
              ready={!!agents}
            />
            <Row
              label="Default runner"
              detail={setup?.issueVms ? "VM capacity configured" : "Set up later"}
              status={setup?.issueVms ? "Available" : "Optional"}
              ready={!!setup?.issueVms}
            />
          </>
        )}
      </div>
      {member && allowance?.grantEndsAt != null && (
        <p>Grant ends {new Date(allowance.grantEndsAt).toLocaleString()}</p>
      )}
      {member && allowance && !available && (
        <p className="guide-notice warning">
          <CircleAlert size={17} />
          {allowance.limit === 0
            ? "Work will wait until an admin assigns a VM allowance."
            : "All slots are in use. Work will wait for a free slot."}
        </p>
      )}
      {member && setup && (
        <p className="guide-notice">
          {setup.workspacePays ? (
            <>
              <Users size={17} />
              Your team supplies the agent accounts. You can use them for work in {name}.
            </>
          ) : (
            <>
              <User size={17} />
              Before your first task, sign in to the coding agent your project uses in Settings →
              Agent accounts.
            </>
          )}
        </p>
      )}
      {(agents === undefined ||
        !setup ||
        (member && (!allowance || !sources)) ||
        (!member && provider && !network)) && (
        <Button variant="outline" onClick={() => retry((current) => current + 1)}>
          Refresh access
        </Button>
      )}
    </>
  );
}
