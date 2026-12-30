import { agentSummary } from "./account-summary";
import { workspaceReader } from "./workspace-identity";
import type { ViewStatus } from "./issue-tracker";
import type { InstalledAgent } from "../agents";
import type { AgentAccountUsage, SetupResponse } from "../contract";
import { journalCaught } from "../journal";
import { openAgentDeviceDialog } from "./agent-device-dialog";
import { signInOption } from "./agent-sign-in-options";
import { addAgentNotice, agentName, loadAgents, refreshAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import {
  accountPlugins,
  providerKeyInput,
  providerKeyRow,
  type ProviderKey,
} from "./provider-keys";
import { agentAccountsHeader } from "./settings-pages";
import { renderMarkup } from "./theme";
import {
  gridRow,
  settingsChoice,
  settingsFold,
  settingsHelp,
  settingsRow,
  settingsSection,
  statusGlyph,
} from "./ui/design-markup";

const UNREADABLE_AGENTS =
  "The installed agents could not be loaded. Reload to sign in to an account.";

export type CentralAccount = {
  id: string;
  agent: string;
  extraUsage: boolean;
  enabled?: boolean;
  signingIn: boolean;
  health?: "healthy" | "expiring";
  credential: { refreshedAt: number; runner: string | null; expiresAt?: number } | null;
  usage: AgentAccountUsage | null;
  signIn?: { id: string; label: string };
  email?: string;
  noticeAccepted?: true;
  allowance?: { reached: boolean; resetsAt: number | null; recheckAt: number | null };
};
export type AccountsView = {
  canManage: boolean;
  offAgents?: string[];
  requirements?: Record<string, keyof typeof policyNames>;
  expanded?: Set<string>;
  accounts: CentralAccount[] | null;
  providers: ProviderKey[];
  /* Why: Null until the list loads. Accounts then show without sign-in, never as "not installed". */
  agents: InstalledAgent[] | null;
  busy: string | null;
  error: string | null;
  rowError?: { id: string; message: string } | null;
  confirm: string | null;
  removing?: string | null;
  checkedKey?: string | null;
  editingKey?: string | null;
  open?: string | null;
  admin?: boolean;
  workspacePays?: boolean;
  browser?: { id: string; url: string | null } | null;
};

const NOT_YOURS = new Set([
  "Agent account belongs to another member",
  "Runner belongs to another member",
]);
function when(time: number, withDay: boolean): string {
  return new Date(time).toLocaleString([], {
    ...(withDay ? { weekday: "short" } : {}),
    hour: "numeric",
    minute: "2-digit",
  });
}

function limitReached(account: CentralAccount) {
  return (account.usage?.limits ?? []).filter((limit) => limit.usedPercent >= 100);
}

export function accountState(account: CentralAccount) {
  if (account.enabled === false) return ["stopped", "Disabled"] as const;
  if (account.signingIn) return ["running", "Signing in"] as const;
  if (!account.credential) return ["awaiting_input", "Signed out"] as const;
  if (account.health === "expiring") return ["awaiting_input", "Token expiring"] as const;
  if (limitReached(account).length || account.allowance?.reached)
    return account.extraUsage
      ? (["awaiting_input", "On extra usage"] as const)
      : (["needs_human", "Limit reached"] as const);
  return ["merged", "Signed in"] as const;
}

function accountBadge(account: CentralAccount, summary: string): string {
  const [state, label] = accountState(account);
  return label === "Signed in" && summary === label ? "" : statusGlyph({ state, label });
}

function accountStatus(account: CentralAccount): string {
  if (account.enabled === false) return "Disabled · runs skip this account";
  const parts: string[] = [];
  if (account.credential?.expiresAt)
    parts.push(`Token valid until ${new Date(account.credential.expiresAt).toLocaleDateString()}`);
  else if (account.credential)
    parts.push(`Refreshed ${when(account.credential.refreshedAt, true)}`);
  if (account.health === "expiring") parts.push("paste a new token to renew it");
  return parts.join(" · ");
}

function accountUsage(account: CentralAccount): string {
  const usage = account.usage;
  const { allowance, signIn } = account;
  if (allowance && signIn && account.credential) {
    const resets = allowance.resetsAt ?? allowance.recheckAt;
    const line = !allowance.reached
      ? "Allowance available"
      : resets
        ? `Allowance reached, resets ${new Date(resets).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
        : "Allowance reached";
    return `<p class="ds-hint" data-account-usage>${esc(account.email ?? "Email not known")}</p><p class="ds-hint" data-account-allowance>${esc(line)}</p>`;
  }
  if (!usage?.limits.length)
    return account.credential && !usage?.unavailable
      ? '<p class="ds-hint">Usage not reported yet</p>'
      : "";
  const now = new Date();
  const meters = usage.limits
    .map((limit) => {
      const used = Math.min(100, Math.max(0, limit.usedPercent));
      const label = limit.window === "5-hour" ? "5 hours" : limit.window;
      const reset = limit.resetsAt;
      const next =
        reset === null ? "" : when(reset, new Date(reset).toDateString() !== now.toDateString());
      const percent = used > 0 && used < 1 ? "&lt;1" : Math.floor(used);
      return `<div class="meter-row">
        <div class="meter-label"><span>${esc(label)}</span><strong>${percent}% used</strong></div>
        <progress class="meter account-meter" max="100" value="${used}" aria-label="${esc(limit.window)} usage"></progress>
        ${next ? `<span class="meter-reset">Resets ${esc(next)}</span>` : ""}
      </div>`;
    })
    .join("");
  return `<div class="acct-usage" data-account-usage>${meters}</div>`;
}

function usageUpdated(account: CentralAccount): string {
  const usage = account.usage;
  if (!usage || account.enabled === false || account.allowance) return "";
  const warning = usage.unavailable ?? (usage.stale ? "Usage may be out of date" : "");
  const checked = Number.isFinite(usage.observedAt)
    ? settingsHelp(
        "usage",
        "Last checked " +
          new Date(usage.observedAt).toLocaleString() +
          ". Usage is the share of each limit already used.",
      )
    : "";
  return (
    checked + (warning ? `<span class="ds-hint" data-usage-warning>${esc(warning)}</span>` : "")
  );
}

type SignInKind = InstalledAgent["signIns"][number]["kind"];

function signInOf(account: CentralAccount, view: AccountsView, kind: SignInKind) {
  const agent = view.agents?.find(({ id }) => id === account.agent);
  return agent?.signIns.find((method) => method.kind === kind);
}

function accountTitle(account: CentralAccount, view: AccountsView): string {
  if (account.signIn) return account.signIn.label;
  const agent = view.agents?.find(({ id }) => id === account.agent);
  const methods = agent?.signIns.filter(({ kind }) => kind !== "browser") ?? [];
  return account.credential && methods.length === 1 ? methods[0]!.label : "Your sign-in";
}

function confirmation(account: CentralAccount, view: AccountsView, busy: string): string {
  const name = agentName(view.agents ?? [], account.agent);
  const [label, hint, action, yes, no] =
    view.confirm === account.id
      ? [
          `Sign out of ${name} on every runner?`,
          "Runs using it stop at their next request.",
          "sign-out-confirm",
          "Sign out everywhere",
          "Keep signed in",
        ]
      : [
          `Remove this ${name} account?`,
          "Paws stops using it and forgets its sign-in. Runs using it stop at their next request.",
          "remove-confirm",
          "Remove account",
          "Keep account",
        ];
  return `<div role="alert">${settingsRow({ label, hint }, `<div class="acct-buttons"><button class="btn compact danger" type="button" data-account-action="${action}"${busy}>${yes}</button><button class="btn compact" type="button" data-account-action="keep">${no}</button></div>`)}</div>`;
}

function accountPanel(account: CentralAccount, view: AccountsView, busy: string): string {
  if (view.confirm === account.id || view.removing === account.id)
    return `<div class="acct-panel">${confirmation(account, view, busy)}</div>`;
  const button = (action: string, text: string, kind = "", disabled = busy) =>
    `<button class="btn compact${kind}" type="button" data-account-action="${action}"${disabled}>${text}</button>`;
  const buttons = (...html: string[]) => `<div class="acct-buttons">${html.join("")}</div>`;
  const status = account.credential
    ? `<p class="ds-hint" data-account-status>${esc(accountStatus(account))}</p>`
    : "";
  const agent = view.agents?.find(({ id }) => id === account.agent);
  const signIn = account.credential
    ? settingsRow({ label: "Sign-in" }, `${buttons(button("sign-out", "Sign out"))}${status}`)
    : "";
  const again =
    agent &&
    view.requirements?.[account.agent] !== "api_key" &&
    account.credential &&
    account.enabled !== false
      ? agent.signIns
          .filter(({ kind }) => kind !== "browser")
          .map((method) =>
            signInOption(agent, method, { busy: Boolean(busy), signedIn: !account.signIn }),
          )
      : [];
  const extra = settingsChoice({
    kind: "toggle",
    label: "Keep running on extra usage",
    defaultChecked: account.extraUsage,
    disabled: Boolean(busy),
    ...{ "data-account-action": "extra-usage" },
  });
  const off = account.enabled === false;
  return `<div class="acct-panel">${[
    signIn,
    ...again,
    agent?.supports.extraUsage
      ? settingsRow(
          { label: "Extra usage", hint: "Your provider may bill usage beyond the subscription." },
          extra,
        )
      : "",
    settingsRow(
      { label: "Account" },
      buttons(
        button(off ? "enable" : "disable", off ? "Enable" : "Disable"),
        button("remove", "Remove", " danger"),
      ),
    ),
  ].join("")}</div>`;
}

function accountRow(account: CentralAccount, view: AccountsView, summary: string) {
  const name = esc(agentName(view.agents ?? [], account.agent));
  const title = esc(accountTitle(account, view));
  const busy = view.busy ? " disabled" : "";
  const status = view.canManage ? "" : accountStatus(account);
  const statusLine = status ? `<p class="ds-hint" data-account-status>${esc(status)}</p>` : "";
  const error =
    view.rowError?.id === account.id
      ? `<p class="acct-message acct-error" role="alert" data-account-error>${esc(view.rowError.message)}</p>`
      : "";
  if (view.agents && !view.agents.some(({ id }) => id === account.agent)) {
    const remove = `<button class="btn compact danger" type="button" data-account-action="remove"${busy}>Remove<span class="sr-only"> the ${name} account</span></button>`;
    const row = gridRow(
      { className: "acct-row", id: `account-row-${account.id}`, tabIndex: -1 },
      `<div class="acct-title"><strong>${title}</strong></div><span class="acct-detail">Agent not installed</span><span></span><div class="acct-manage">${view.canManage ? remove : ""}</div>`,
    );
    return `<li class="acct-item" data-account-id="${esc(account.id)}">${row}${error}${view.canManage && view.removing === account.id ? confirmation(account, view, busy) : ""}</li>`;
  }
  const expiry =
    account.health === "expiring" && account.credential?.expiresAt
      ? `<p class="ds-hint">Token valid until ${new Date(account.credential.expiresAt).toLocaleDateString()}</p>`
      : "";
  const open = view.canManage && view.open === account.id;
  const renew =
    view.canManage && account.health === "expiring" && !open
      ? `<button class="btn compact primary" type="button" data-account-action="open" data-account-renew>Renew sign-in</button>`
      : "";
  const detail =
    account.enabled === false
      ? '<p class="ds-hint">Runs skip this account</p>'
      : `${expiry}${renew}${accountUsage(account)}`;
  const manage = view.canManage
    ? `<button class="btn compact" type="button" data-account-manage data-account-action="${open ? "close" : "open"}" aria-expanded="${open}" aria-label="${open ? "Close" : "Manage"} ${name}">${open ? "Close" : "Manage"}</button>`
    : "";
  const row = gridRow(
    {
      className: "acct-row",
      id: `account-row-${account.id}`,
      tabIndex: -1,
      role: "group",
      "aria-label": `${agentName(view.agents ?? [], account.agent)} account`,
    },
    `<div class="acct-title"><strong>${title}</strong>${usageUpdated(account)}${statusLine}</div><div class="acct-detail">${detail}</div>${accountBadge(account, summary)}<div class="acct-manage">${manage}</div>`,
  );
  const panel = open || [view.confirm, view.removing].includes(account.id);
  return `<li class="acct-item" data-account-id="${esc(account.id)}">${row}${error}${view.canManage && panel ? accountPanel(account, view, busy) : ""}</li>`;
}

function keyError({ name }: ProviderKey, view: AccountsView): string {
  if (view.checkedKey === name)
    return '<p class="ds-hint" role="status" data-key-checked>Key accepted</p>';
  return view.rowError?.id === providerKeyInput(name)
    ? `<p class="acct-error" role="alert" data-key-error>${esc(view.rowError.message)}</p>`
    : "";
}

/* Why: Choosing how to sign in adds the account, so there is nothing else to fill in. */
function signInOptions(
  agent: InstalledAgent,
  account: CentralAccount | undefined,
  view: AccountsView,
): string {
  const used =
    account && (account.enabled === false || account.credential !== null || account.signingIn);
  if (!view.canManage || used || !agent.signIns.length) return "";
  const browser = account && view.browser?.id === account.id ? view.browser : null;
  const open = browser && {
    url: browser.url,
    accepted: account?.noticeAccepted === true,
    admin: view.admin === true,
  };
  const options = agent.signIns.map((method) =>
    signInOption(agent, method, { busy: Boolean(view.busy), personal: true, browser: open }),
  );
  return `<div class="acct-panel" data-sign-in-options="${esc(agent.id)}"${account ? ` data-option-account="${esc(account.id)}"` : ""}>${options.join("")}</div>`;
}

const policyNames = {
  api_key: "API key",
  subscription: "Subscription",
  either: "Subscription or API key",
};

function accountGroups(view: AccountsView): string {
  const agents = view.agents ?? [];
  const accounts = view.accounts ?? [];
  const removed = new Set(accounts.map(({ agent }) => agent));
  for (const { id } of agents) removed.delete(id);
  const required: string[] = [];
  const optional: string[] = [];
  const available = [...agents, ...Array.from(removed, (id) => ({ id, signIns: null }))];
  const active = available.find(({ id }) => view.requirements?.[id])?.id ?? available[0]?.id;
  for (const agent of available) {
    const { id, signIns } = agent;
    const account = accounts.find((row) => row.agent === id);
    const off = view.offAgents?.includes(id);
    const label = agentName(agents, id);
    const rule = view.requirements?.[id];
    const method = rule && policyNames[rule];
    const option =
      signIns && !off && rule !== "api_key"
        ? signInOptions(agent as InstalledAgent, account, view)
        : "";
    const key =
      rule !== "subscription" &&
      view.providers.find((p) => p.saved && p.state === "ready" && p.agents.includes(label));
    const note = off
      ? "Off for this workspace"
      : !view.agents
        ? ""
        : !signIns
          ? "This agent is not installed. Its saved accounts cannot run."
          : rule === "api_key"
            ? "Use a compatible provider key below."
            : !signIns.length
              ? rule === "subscription"
                ? "No installed provider has a plan login for this agent. Ask an admin to check the requirement."
                : "No installed provider has a login for this agent. Save a key under Providers."
              : "";
    if (!account && !note && !option && !key && !rule) continue;
    const value = off
      ? "Off"
      : !signIns
        ? "Not installed"
        : account?.signingIn
          ? "Signing in"
          : account?.credential && rule !== "api_key"
            ? accountState(account)[1]
            : key
              ? (key.key?.label ?? key.label) + " · Connected"
              : rule
                ? "Sign in"
                : "Optional";
    const policy = method
      ? settingsRow(
          {
            label: "Workspace requirement",
            help: "Only the allowed methods are shown.",
          },
          method,
        )
      : "";
    const list = account
      ? `<ol class="acct-list" data-agent-group="${esc(id)}">${accountRow(account, view, value)}</ol>`
      : "";
    const fold = settingsFold(
      {
        id: "personal-agent-" + id,
        label,
        value,
        open: view.expanded ? view.expanded.has(id) : id === active,
      },
      policy + (note ? `<p class="acct-message">${note}</p>` : "") + list + option,
    );
    (rule ? required : optional).push(fold);
  }
  const group = (heading: string, rows: string[]) =>
    rows.length
      ? `<section class="acct-group">${settingsSection(heading)}${rows.join("")}</section>`
      : "";
  return group("Required by your workspace", required) + group("Optional accounts", optional);
}

export function renderAgentAccountSettings(view: AccountsView): string {
  if (view.workspacePays)
    return `<section class="acct-page">${agentAccountsHeader()}<p class="acct-message" data-workspace-pays>Your workspace pays for agent work. You don't need an agent account.</p></section>`;
  const message = view.error
    ? `<p class="acct-message acct-error" role="alert">${esc(view.error)}</p>`
    : view.busy
      ? `<p class="acct-message" role="status">${esc(view.busy)}</p>`
      : "";
  if (!view.accounts)
    return `<section class="acct-page">${agentAccountsHeader()}${message}</section>`;
  const agents = view.agents ?? [];
  const groups = accountGroups(view);
  /* Why: Keep a saved key removable after a policy change, even if no agent can use it for new work. */
  const providers = view.providers.filter(
    (provider) =>
      provider.saved ||
      !view.agents ||
      !provider.agents.length ||
      provider.agents.some((label) => {
        const agent = agents.find((entry) => entry.label === label);
        return !agent || view.requirements?.[agent.id] !== "subscription";
      }),
  );
  const keys = providers.length
    ? `<section class="acct-group" data-providers>${settingsSection("Providers", "Save one personal API key per provider. Compatible agents share it when workspace policy allows API keys.")}<div class="acct-panel">${providers.map((key) => `${keyError(key, view)}${providerKeyRow(key, view.editingKey === key.name, Boolean(view.busy))}`).join("")}</div></section>`
    : "";
  const wide = view.accounts.some((account) => accountState(account)[1].length > 10);
  return `<section class="acct-page${wide ? " acct-status-wide" : ""}">${agentAccountsHeader()}${message}${!view.agents || agents.length ? "" : addAgentNotice(view.admin === true)}${groups || (agents.length ? '<p class="acct-message">No agent accounts yet.</p>' : "")}${keys}${view.admin ? accountPlugins(view.agents, view.providers) : ""}</section>`;
}

export function createAgentAccountSettings(summary?: (status: ViewStatus) => void): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let view: AccountsView = {
    canManage: false,
    accounts: null,
    providers: [],
    agents: null,
    busy: null,
    error: null,
    confirm: null,
  };
  let reader = workspaceReader();
  let headerStatus: ViewStatus | null = null;
  const paint = () => {
    if (root && reader === workspaceReader()) {
      const folds = root.querySelectorAll<HTMLDetailsElement>('details[id^="personal-agent-"]');
      if (folds.length)
        view.expanded = new Set(
          [...folds]
            .filter((fold) => fold.open)
            .map((fold) => fold.id.slice("personal-agent-".length)),
        );
      renderMarkup(root, renderAgentAccountSettings(view));
      if (headerStatus && root.isConnected) summary?.(headerStatus);
    }
  };
  const request = async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(new URL(path, engine!), {
      method,
      cache: "no-store",
      headers: {
        ...(method === "GET" ? {} : { "x-paws-csrf": readCsrfToken(document) }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result)
      throw Object.assign(
        new Error(result?.error ?? "Agent accounts could not be reached. Try again."),
        { status: response.status },
      );
    return result as T;
  };
  const load = async () => {
    const owner = reader;
    const [listing, installed, setup] = await Promise.all([
      request<{
        canManage: boolean;
        admin?: boolean;
        accounts: CentralAccount[];
        providers?: ProviderKey[];
        offAgents?: string[];
        requirements?: AccountsView["requirements"];
      }>("/api/runners/agent-accounts"),
      loadAgents(engine!),
      request<SetupResponse>("/api/setup").catch((error) => {
        journalCaught(error, "agent-account-settings.load.setup", null);
        return null;
      }),
    ]);
    if (owner !== reader || owner !== workspaceReader()) return;
    view.workspacePays = setup?.workspacePays === true;
    headerStatus = view.workspacePays
      ? { tone: "ok", label: "Workspace pays" }
      : setup && installed
        ? agentSummary(setup, installed, listing)
        : { tone: "warn", label: "Account status unavailable" };
    view.canManage = listing.canManage;
    view.admin = listing.admin === true;
    view.accounts = listing.accounts;
    view.providers = listing.providers ?? [];
    view.offAgents = listing.offAgents ?? [];
    view.requirements = listing.requirements ?? {};
    view.agents = installed?.agents ?? view.agents;
    if (!installed) view.error = UNREADABLE_AGENTS;
  };
  const run = async (busy: string, change?: () => Promise<void>, id?: string) => {
    if (!engine || (view.busy && change)) return;
    Object.assign(view, {
      busy,
      checkedKey: null,
      error: null,
      confirm: null,
      removing: null,
      rowError: null,
    });
    paint();
    try {
      await change?.();
      await load();
    } catch (error) {
      journalCaught(error, "agent-account-settings.run", null);
      const message = error instanceof Error ? error.message : "Try again.";
      const status = (error as { status?: number }).status;
      // Why: Another tab can have added or removed the account. The list then shows it as it is, so the next try works.
      if (status === 404 || status === 409)
        await load().catch((failed) =>
          journalCaught(failed, "agent-account-settings.run.load", null),
        );
      const drawn =
        view.providers.some(({ name }) => providerKeyInput(name) === id) ||
        view.accounts?.some((account) => account.id === id);
      if (
        id &&
        drawn &&
        ((status === 403 && NOT_YOURS.has(message)) ||
          id.startsWith(providerKeyInput("")) ||
          view.browser?.id === id)
      )
        view.rowError = { id, message };
      else view.error = message;
    }
    view.busy = null;
    paint();
  };
  const accountPath = (id: string) => `/api/runners/agent-accounts/${encodeURIComponent(id)}`;
  /* Why: The page keeps the new account at once, so a sign-in that fails can be tried again on it. */
  const accountFor = async (agent: string, id: string | undefined) => {
    if (id) return id;
    const created = await request<{ id: string }>("/api/runners/agent-accounts", "POST", { agent });
    const account = { agent, extraUsage: false, signingIn: false };
    view.accounts = [
      ...(view.accounts ?? []),
      { ...account, id: created.id, credential: null, usage: null },
    ];
    return created.id;
  };
  const signIn = async (agent: string, id: string | undefined) => {
    let account = id;
    if (!account)
      await run("Starting sign-in…", async () => {
        account = await accountFor(agent, id);
      });
    if (!account) return;
    const path = `${accountPath(account)}/device`;
    openAgentDeviceDialog(
      agentName(view.agents!, agent),
      <T>(method: string) => request<T>(path, method),
      () => void run("Loading agent accounts…"),
    );
  };
  const browserStart = async (id: string) => {
    const started = await request<{ url: string }>(`${accountPath(id)}/browser-sign-in`, "POST");
    view.browser = { id, url: started.url };
  };
  const keyPath = (name: string) =>
    `/api/runners/agent-accounts/provider-keys/${encodeURIComponent(name)}`;
  const keyClick = (action: string, name: string) => {
    view.checkedKey = null;
    if (action === "check") {
      void run(
        "Checking the key…",
        async () => {
          await request(keyPath(name) + "/check", "POST");
          view.checkedKey = name;
        },
        providerKeyInput(name),
      );
      return;
    }
    if (action === "remove") {
      const label = view.providers.find((key) => key.name === name)?.label ?? name;
      if (!confirm(`Remove your ${label} key? Work that uses it waits until you save another.`))
        return;
      void run("Removing the key…", () => request(keyPath(name), "DELETE"), providerKeyInput(name));
      return;
    }
    view.editingKey = action === "replace" || action === "add" ? name : null;
    view.rowError = null;
    paint();
    if (view.editingKey) document.getElementById(providerKeyInput(name))?.focus();
  };
  const target = (element: Element) => {
    const options = element.closest<HTMLElement>("[data-sign-in-options]")?.dataset;
    const id =
      options?.optionAccount ??
      element.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
    const agent = options?.signInOptions ?? view.accounts?.find((entry) => entry.id === id)?.agent;
    return { id, agent };
  };
  const click = (event: Event) => {
    const keyButton = (event.target as Element).closest<HTMLElement>("[data-key-action]");
    if (keyButton) return keyClick(keyButton.dataset.keyAction!, keyButton.dataset.provider!);
    const control = (event.target as Element).closest<HTMLElement>("[data-account-action]");
    if (!control) return;
    const { id, agent } = target(control);
    const action = control.dataset.accountAction;
    if (action === "sign-in" && agent) return void signIn(agent, id);
    if (action === "browser" && agent)
      return void run(
        "Starting sign-in…",
        async () => {
          const account = await accountFor(agent, id);
          // Why: Another tab may have accepted the terms or signed in since the list was read.
          await load();
          const added = view.accounts?.find((entry) => entry.id === account);
          if (added?.credential) return;
          const terms = added && signInOf(added, view, "browser")?.notice;
          const asks = Boolean(terms && !added?.noticeAccepted);
          view.browser = asks ? { id: account, url: null } : null;
          if (!asks) await browserStart(account);
        },
        id,
      );
    if (!id) return;
    if (action === "extra-usage")
      void run(
        "Saving extra usage…",
        () =>
          request(`${accountPath(id)}/extra-usage`, "PUT", {
            extraUsage: (control as HTMLInputElement).checked,
          }),
        id,
      );
    else if (action === "open" || action === "close") {
      Object.assign(view, {
        open: action === "close" ? null : id,
        confirm: null,
        removing: null,
        rowError: null,
      });
      paint();
      const row = [...(root?.querySelectorAll<HTMLElement>("[data-account-id]") ?? [])].find(
        (entry) => entry.dataset.accountId === id,
      );
      const next = "accountRenew" in control.dataset ? "[data-account-token] input" : null;
      const manage = `[data-account-action="${action === "open" ? "close" : "open"}"]`;
      (
        (next && row?.querySelector<HTMLElement>(next)) ||
        row?.querySelector<HTMLElement>(manage)
      )?.focus();
    } else if (action === "browser-cancel") {
      view.browser = null;
      view.rowError = null;
      paint();
    } else if (action === "browser-accept")
      void run(
        "Recording the acceptance…",
        async () => {
          await request(`${accountPath(id)}/notice`, "POST");
          await browserStart(id);
        },
        id,
      );
    else if (action === "sign-out" || action === "keep") {
      view.confirm = action === "keep" ? null : id;
      view.removing = null;
      view.open = id;
      paint();
    } else if (action === "remove") {
      view.removing = id;
      view.confirm = null;
      view.open = id;
      paint();
    } else if (action === "remove-confirm")
      void run("Removing the account…", () => request(accountPath(id), "DELETE"), id);
    else if (action === "enable" || action === "disable")
      void run(
        action === "enable" ? "Enabling the account…" : "Disabling the account…",
        () =>
          request(`${accountPath(id)}/enabled`, "PUT", {
            enabled: action === "enable",
          }),
        id,
      );
    else if (action === "sign-out-confirm")
      void run(
        "Signing out everywhere…",
        () => request(`${accountPath(id)}/credential`, "DELETE"),
        id,
      );
  };
  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (form.matches("[data-account-token]")) {
      event.preventDefault();
      const { id, agent } = target(form);
      const input = form.querySelector<HTMLInputElement>("input")!;
      const token = input.value.trim();
      input.value = "";
      if (agent && token)
        void run(
          "Checking the token…",
          async () => {
            const account = await accountFor(agent, id);
            await request(`${accountPath(account)}/token`, "PUT", { token });
          },
          id,
        );
      return;
    }
    if (form.matches("[data-sign-in-address]")) {
      event.preventDefault();
      const { id } = target(form);
      const address = form.querySelector<HTMLInputElement>("input")!.value.trim();
      if (id && address)
        void run(
          "Finishing sign-in…",
          async () => {
            await request(`${accountPath(id)}/browser-sign-in`, "PUT", { address });
            view.browser = null;
          },
          id,
        );
      return;
    }
    if (!form.matches("[data-provider-key]")) return;
    event.preventDefault();
    const name = form.dataset.providerKey!;
    const input = form.querySelector<HTMLInputElement>("input")!;
    const key = input.value.trim();
    input.value = "";
    if (key)
      void run(
        "Checking the key…",
        async () => {
          await request(keyPath(name), "PUT", { key });
          view.editingKey = null;
        },
        providerKeyInput(name),
      );
  };
  const listeners = { click, submit };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      for (const [name, listener] of Object.entries(listeners))
        root?.removeEventListener(name, listener);
      if (engine !== nextEngine || reader !== workspaceReader()) {
        reader = workspaceReader();
        headerStatus = null;
        view = {
          canManage: false,
          accounts: null,
          agents: null,
          providers: [],
          busy: null,
          error: null,
          confirm: null,
        };
      }
      root = next;
      engine = nextEngine;
      for (const [name, listener] of Object.entries(listeners))
        root.addEventListener(name, listener);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to manage agent accounts.";
        paint();
      } else if (!view.accounts && !view.busy) void run("Loading agent accounts…");
      else {
        paint();
        const known = view.error === UNREADABLE_AGENTS ? null : view.agents;
        if (view.accounts)
          void refreshAgents(engine, next, known, (listed, repaint) => {
            if (root !== next || engine !== nextEngine) return;
            view.agents = listed;
            if (view.error === UNREADABLE_AGENTS) view.error = null;
            if (repaint) paint();
          });
      }
    },
  };
}
