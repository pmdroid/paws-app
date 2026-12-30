import { useEffect, useState, useSyncExternalStore } from "react";
import {
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Cpu,
  Info,
  Link2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import type { SetupResponse } from "../contract";
import type { InstalledAgentsResponse } from "../agents";
import { journalCaught } from "../journal";
import type { CentralAccount } from "./agent-account-settings";
import type { ProviderKey } from "./provider-keys";
import { routeHref } from "./route";
import {
  personalSignIn,
  setPersonalAgents,
  subscribeSettingsPages,
  type UserSettingsPage,
} from "./settings-pages";
import { usd, type VmSpend } from "./vm-spend";
import { workspaceReader } from "./workspace-identity";

type Status = { tone: "ok" | "warn" | "bad" | "mute"; label: string; detail: string };
type Accounts = { accounts: CentralAccount[]; providers?: ProviderKey[]; offAgents?: string[] };
export type Connections = {
  entries: { label: string; member?: { status?: { connected?: boolean } | null } }[];
};
export type Clients = { connections: { state: string }[] };
type Machines = { allowance: { inUse: number; limit: number } };
const unavailable: Status = { tone: "warn", label: "Unavailable", detail: "Open to try again" };
const pending: Status = { tone: "mute", label: "Checking", detail: "Reading your settings" };

export function agentSummary(
  setup: SetupResponse,
  installed: InstalledAgentsResponse,
  listing: Accounts,
): Status {
  const eligible = installed.agents.filter((a) => !listing.offAgents?.includes(a.id));
  const need = setup.accountNeeds?.[0];
  if (need) {
    const name = eligible.find((a) => a.id === need.agent)?.label ?? need.agent;
    return {
      tone: "warn",
      label: need.state === "expired" ? "Sign-in expired" : "Sign-in needed",
      detail: "Sign in to " + name,
    };
  }
  const ready: string[] = [];
  for (const a of eligible) {
    const account = listing.accounts.find((entry) => entry.agent === a.id);
    if (account?.signingIn) return { tone: "warn", label: "Signing in", detail: a.label };
    if (account?.enabled === false) continue;
    const method = a.signIns.find((m) => m.id === account?.signIn?.id);
    if (method?.notice && !account?.noticeAccepted)
      return { tone: "warn", label: "Approval needed", detail: method.label };
    if (account?.credential?.expiresAt && account.credential.expiresAt <= Date.now())
      return { tone: "warn", label: "Sign-in expired", detail: a.label };
    if (account?.health === "expiring")
      return { tone: "warn", label: "Token expiring", detail: a.label };
    if (account?.allowance?.reached && !account.extraUsage)
      return { tone: "warn", label: "Limit reached", detail: a.label };
    if (
      account?.credential ||
      listing.providers?.some(
        (key) =>
          key.saved &&
          key.state === "ready" &&
          (key.agents.includes(a.id) || key.agents.includes(a.label)),
      )
    )
      ready.push(a.label);
  }
  return ready.length
    ? {
        tone: "ok",
        label: ready.length + " ready",
        detail: new Intl.ListFormat("en").format(ready) + " connected",
      }
    : { tone: "mute", label: "Not connected", detail: "Choose an agent to sign in" };
}

export function vmSummary(
  { spentUsd, monthlyLimitUsd }: VmSpend,
  { allowance: { inUse, limit } }: Machines,
): Status {
  const usage = inUse + " of " + limit + " in use";
  if (spentUsd === null) return { tone: "warn", label: "Spend unavailable", detail: usage };
  const detail = usd(spentUsd) + " of " + usd(monthlyLimitUsd) + " this month · " + usage;
  if (spentUsd >= monthlyLimitUsd) return { tone: "bad", label: "Budget reached", detail };
  if (inUse >= limit)
    return { tone: "warn", label: limit === 0 ? "No allowance" : "At capacity", detail };
  return { tone: "ok", label: "Within limits", detail };
}

export function connectionSummary({ entries }: Connections, clients: Clients): Status {
  const services = entries.filter((e) => e.member);
  const linked = services.filter((e) => e.member?.status?.connected).map((e) => e.label);
  const count = clients.connections.filter((c) => c.state === "active").length;
  if (count) linked.push(count + (count === 1 ? " MCP client" : " MCP clients"));
  return linked.length
    ? {
        tone: "ok",
        label: linked.length + Math.max(0, count - 1) + " connected",
        detail: linked.join(", "),
      }
    : {
        tone: "mute",
        label: "None connected",
        detail: services.length ? "Link a service" : "No connected services",
      };
}

const icons = { ok: CheckCircle2, bad: CircleAlert, warn: TriangleAlert, mute: Info };
function SummaryRow({
  page,
  title,
  icon: Icon,
  status = pending,
}: {
  page: UserSettingsPage;
  title: string;
  icon: LucideIcon;
  status: Status | undefined;
}) {
  const Flag = icons[status.tone];
  return (
    <a href={routeHref({ view: "settings", page })} className="adm-row">
      <Icon aria-hidden="true" />
      <span className="adm-copy">
        <b>{title}</b>
        <small>{status.detail}</small>
      </span>
      <span className={"flag " + status.tone}>
        <Flag size={14} aria-hidden="true" />
        {status.label}
      </span>
      <ChevronRight aria-hidden="true" />
    </a>
  );
}

export function AccountSummary({ local }: { local: boolean }) {
  const showAgents = useSyncExternalStore(subscribeSettingsPages, personalSignIn, personalSignIn);
  const [agents, agent] = useState<Status>();
  const [connections, connect] = useState<Status>();
  const [machines, machine] = useState<Status>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const reader = workspaceReader();
    const current = () => !signal.aborted && reader === workspaceReader();
    async function read<T>(path: string): Promise<T> {
      const response = await fetch(path, { cache: "no-store", signal });
      if (!response.ok) throw new Error("Personal setting unavailable (" + response.status + ")");
      return response.json() as Promise<T>;
    }
    function load(work: Promise<Status>, apply: (value: Status) => void) {
      void work
        .then((result) => {
          if (current()) apply(result);
        })
        .catch((error: unknown) => {
          if (!current()) return;
          journalCaught(error, "account.summary", null);
          apply(unavailable);
        });
    }
    load(
      Promise.all([
        read<Connections>("/api/settings/plugins"),
        local ? { connections: [] } : read<Clients>("/api/mcp-connections"),
      ]).then(([plugins, clients]) => connectionSummary(plugins, clients)),
      connect,
    );
    if (!local)
      load(
        Promise.all([
          read<VmSpend>("/api/settings/issue-vm/own-spend"),
          read<Machines>("/api/runners/issue-vms?own=1"),
        ]).then(([spend, vms]) => vmSummary(spend, vms)),
        machine,
      );
    load(
      read<SetupResponse>("/api/setup").then(async (setup) => {
        if (!current()) return pending;
        setPersonalAgents(!setup.workspacePays);
        if (!personalSignIn()) return pending;
        const [installed, listing] = await Promise.all([
          read<InstalledAgentsResponse>("/api/agents"),
          read<Accounts>("/api/runners/agent-accounts"),
        ]);
        if (!current()) return pending;
        setPersonalAgents(
          true,
          installed.agents.some((a) => !listing.offAgents?.includes(a.id)),
        );
        return agentSummary(setup, installed, listing);
      }),
      agent,
    );
    return () => controller.abort();
  }, [local]);
  return (
    <div className="account-summary">
      {showAgents && (
        <SummaryRow title="Agent accounts" icon={Bot} page="agent-accounts" status={agents} />
      )}
      <SummaryRow title="Connections" icon={Link2} page="connections" status={connections} />
      {!local && <SummaryRow title="VM costs" icon={Cpu} page="vm-costs" status={machines} />}
    </div>
  );
}
