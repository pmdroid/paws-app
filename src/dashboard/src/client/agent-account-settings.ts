import type { InstalledAgent } from "../agents";
import type { AgentAccountUsage } from "../contract";
import { journalCaught } from "../journal";
import { openAgentDeviceDialog } from "./agent-device-dialog";
import { addAgentNotice, agentName, loadAgents, refreshAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { agentAccountsHeader } from "./settings-pages";
import { renderMarkup } from "./theme";
import {
  gridRow,
  settingsChoice,
  settingsRow,
  settingsSection,
  statusGlyph,
} from "./ui/design-markup";

const UNREADABLE_AGENTS =
  "The installed agents could not be loaded. Reload to sign in to an account.";

export type CentralAccount = {
  id: string;
  agent: string;
  label: string;
  extraUsage: boolean;
  enabled?: boolean;
  signingIn: boolean;
  auth?: "api_key";
  health?: "healthy" | "expiring";
  credential: { refreshedAt: number; runner: string | null; expiresAt?: number } | null;
  usage: AgentAccountUsage | null;
  signInMethod?: "google-ai-plan";
  email?: string;
  googleTermsAccepted?: true;
  allowance?: { reached: boolean; resetsAt: number | null; recheckAt: number | null };
};
export type AccountsView = {
  canManage: boolean;
  offAgents?: string[];
  accounts: CentralAccount[] | null;
  /* Why: Null until the list loads. Accounts then show without sign-in, never as "not installed". */
  agents: InstalledAgent[] | null;
  runners: Record<string, string> | null;
  busy: string | null;
  error: string | null;
  rowError?: { id: string; message: string; renameDraft?: string } | null;
  confirm: string | null;
  removing?: string | null;
  apiKey?: string | null;
  open?: string | null;
  admin?: boolean;
  googleNotice?: { text: string; url: string };
  google?: { id: string; url: string | null } | null;
};

const DAY = 86_400_000;
const NOT_YOURS = new Set([
  "Agent account belongs to another member",
  "Runner belongs to another member",
]);
const CHEVRON = (path: string) =>
  `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"></path></svg>`;
const UP = CHEVRON("m18 15-6-6-6 6");
const DOWN = CHEVRON("m6 9 6 6 6-6");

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

function accountBadge(account: CentralAccount): string {
  const [state, label] = accountState(account);
  return statusGlyph({ state, label });
}

function accountStatus(account: CentralAccount, runners: Record<string, string> | null): string {
  const runner = (id: string | null) => (id ? (runners?.[id] ?? id) : "a runner");
  if (account.enabled === false) return "Disabled · runs skip this account";
  const parts: string[] = [];
  if (account.credential?.expiresAt)
    parts.push(`Token valid until ${new Date(account.credential.expiresAt).toLocaleDateString()}`);
  else if (account.credential)
    parts.push(
      `Refreshed ${when(account.credential.refreshedAt, true)}${account.credential.runner ? ` by ${runner(account.credential.runner)}` : ""}`,
    );
  if (account.health === "expiring") parts.push("paste a new token to renew it");
  return parts.join(" · ");
}

function accountUsage(account: CentralAccount): string {
  const usage = account.usage;
  if (account.auth === "api_key" && account.credential)
    return '<p class="ds-hint" data-account-usage>API key · billed per use</p>';
  if (account.signInMethod === "google-ai-plan" && account.credential) {
    const allowance = account.allowance;
    const resets = allowance?.resetsAt ?? allowance?.recheckAt;
    const line = !allowance?.reached
      ? "Allowance available"
      : resets
        ? `Monthly allowance reached, resets ${new Date(resets).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
        : "Monthly allowance reached";
    return `<p class="ds-hint" data-account-usage>${account.email ? `${esc(account.email)} · ` : ""}Google AI plan</p><p class="ds-hint" data-account-allowance>${esc(line)}</p>`;
  }
  if (!usage) return account.credential ? '<p class="ds-hint">Usage not reported yet</p>' : "";
  const soon = (time: number) => when(time, time - Date.now() > DAY / 2);
  const meters = usage.limits
    .map((limit) => {
      const used = Math.min(100, Math.max(0, Math.round(limit.usedPercent)));
      const window =
        limit.window === "5-hour" ? "5h" : limit.window === "Weekly" ? "7d" : limit.window;
      const reset = limit.resetsAt === null ? "" : `Resets ${soon(limit.resetsAt)}`;
      return `<div class="meter-row"><span class="meter-name">${esc(window)}</span><progress class="meter account-meter" max="100" value="${used}" aria-label="${esc(limit.window)} usage"></progress><span class="meter-value">${used}%</span><span class="meter-reset">${esc(reset)}</span></div>`;
    })
    .join("");
  return `<div class="acct-usage" data-account-usage>${meters}</div>`;
}

function usageUpdated(account: CentralAccount): string {
  const usage = account.usage;
  if (
    !usage ||
    account.enabled === false ||
    account.auth === "api_key" ||
    account.signInMethod === "google-ai-plan"
  )
    return "";
  const minutes = Math.max(0, Math.floor((Date.now() - usage.observedAt) / 60_000));
  const freshness =
    usage.unavailable ?? (usage.stale ? "Usage may be out of date" : `Updated ${minutes} min ago`);
  const checked = Number.isFinite(usage.observedAt)
    ? ` title="Checked ${esc(when(usage.observedAt, true))}"`
    : "";
  return `<span class="ds-hint"${checked}>${esc(freshness)}</span>`;
}

function secretForm(
  field: { id: string; name: string; placeholder: string; save: string; first: boolean },
  attribute: string,
  busy: string,
): string {
  return `<form class="acct-form${field.first ? " acct-first" : ""}" ${attribute}><input id="${field.id}" type="password" name="${field.name}" required maxlength="512" autocomplete="off" spellcheck="false" placeholder="${field.placeholder}"><button class="btn compact primary" type="submit"${busy}>${field.save}</button></form>`;
}

type SignInKind = InstalledAgent["signIns"][number]["kind"];

function signInOf(account: CentralAccount, view: AccountsView, kind: SignInKind) {
  const agent = view.agents?.find(({ id }) => id === account.agent);
  return agent?.signIns.find((method) => method.kind === kind);
}

function authChoice(agent: InstalledAgent | undefined) {
  const methods = new Set(agent?.signIns.map((method) => method.billing));
  // Why: An agent with one kind of sign-in leaves nothing to choose.
  return {
    value: methods.has("subscription") ? "subscription" : "api_key",
    only: methods.size < 2,
  };
}

function tokenRow(account: CentralAccount, view: AccountsView, busy: string): string {
  const id = `account-token-${account.id}`;
  const help = esc(signInOf(account, view, "token")?.help ?? "");
  return settingsRow(
    {
      label: account.credential ? "Replace setup token" : "Setup token",
      controlId: id,
      hint: "No runner needed.",
    },
    `${secretForm({ id: esc(id), name: "token", placeholder: "Token", save: "Save token", first: !account.credential }, `data-account-token="${esc(account.id)}"`, busy)}<p class="ds-hint">${help}</p>`,
  );
}

function apiKeyRow(account: CentralAccount, view: AccountsView, busy: string): string {
  const vendor = signInOf(account, view, "api-key")?.vendor;
  const id = `account-key-${account.id}`;
  return settingsRow(
    { label: "API key", controlId: id },
    secretForm(
      {
        id: esc(id),
        name: "key",
        placeholder: vendor ? `${esc(vendor)} API key` : "API key",
        save: "Save key",
        first: true,
      },
      `data-account-api-key="${esc(account.id)}"`,
      busy,
    ),
  );
}

function nextAction(account: CentralAccount, view: AccountsView, busy: string): string {
  if (!view.canManage || account.signingIn || account.enabled === false) return "";
  if (view.apiKey === account.id || !view.agents) return "";
  if (signInOf(account, view, "token"))
    return (!account.credential || account.health === "expiring") && view.open !== account.id
      ? `<button class="btn compact primary" type="button" data-account-action="open">${account.credential ? "Renew setup token" : "Add setup token"}</button>`
      : "";
  if (account.credential) return "";
  if (!signInOf(account, view, "device"))
    return `<button class="btn compact primary" type="button" data-account-action="api-key"${busy}>Add API key</button>`;
  const google =
    signInOf(account, view, "browser") && view.google?.id !== account.id
      ? `<button class="btn compact" type="button" data-account-action="google"${busy}>Sign in with Google AI plan</button>`
      : "";
  return `<div class="acct-buttons"><button class="btn compact primary" type="button" data-account-action="sign-in"${busy}>Sign in</button>${google}</div>`;
}

function googleRow(account: CentralAccount, view: AccountsView, busy: string): string {
  const notice = view.googleNotice
    ? `<p class="ds-hint" data-google-notice>${esc(view.googleNotice.text)} <a href="${esc(view.googleNotice.url)}" target="_blank" rel="noopener noreferrer">${esc(view.googleNotice.url)}</a></p>`
    : "";
  const cancel = `<button class="btn compact" type="button" data-account-action="google-cancel">Cancel</button>`;
  const row = (controls: string, controlId?: string) =>
    `<div data-google-sign-in>${settingsRow({ label: "Google AI plan", controlId }, notice + controls)}</div>`;
  if (!account.googleTermsAccepted) {
    const accept = view.admin
      ? `<button class="btn compact primary" type="button" data-account-action="google-accept"${busy}>I accept for this account</button>`
      : "";
    const wait = view.admin
      ? ""
      : `<p class="ds-hint" data-google-admin>An admin must accept Google's terms first.</p>`;
    return row(`${wait}<div class="acct-buttons">${accept}${cancel}</div>`);
  }
  const url = view.google?.url;
  const link = url
    ? `<a class="btn compact primary" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-google-link>Open Google sign-in</a>`
    : "";
  const fieldId = `google-address-${account.id}`;
  return row(
    `${link}<form class="acct-form" data-google-address><p class="ds-hint" id="${esc(fieldId)}-hint">Paste the address your browser shows after signing in (it starts with http://127.0.0.1:8085).</p><input id="${esc(fieldId)}" name="address" required maxlength="4096" autocomplete="off" spellcheck="false" aria-describedby="${esc(fieldId)}-hint" placeholder="http://127.0.0.1:8085/oauth2callback?…"><button class="btn compact primary" type="submit"${busy}>Finish sign-in</button>${cancel}</form>`,
    fieldId,
  );
}

function confirmation(account: CentralAccount, view: AccountsView, busy: string): string {
  const [label, hint, action, yes, no] =
    view.confirm === account.id
      ? [
          `Sign ${account.label} out on every runner?`,
          "Runs using it stop at their next request.",
          "sign-out-confirm",
          "Sign out everywhere",
          "Keep signed in",
        ]
      : [
          `Remove ${account.label}?`,
          "Paws stops using it and forgets its sign-in. Runs using it stop at their next request.",
          "remove-confirm",
          "Remove account",
          "Keep account",
        ];
  return `<div role="alert">${settingsRow({ label, hint }, `<div class="acct-buttons"><button class="btn compact danger" type="button" data-account-action="${action}"${busy}>${yes}</button><button class="btn compact" type="button" data-account-action="keep">${no}</button></div>`)}</div>`;
}

function accountPanel(
  account: CentralAccount,
  view: AccountsView,
  busy: string,
  move: string,
): string {
  if (view.confirm === account.id || view.removing === account.id)
    return `<div class="acct-panel">${confirmation(account, view, busy)}</div>`;
  const button = (action: string, text: string, kind = "", disabled = busy) =>
    `<button class="btn compact${kind}" type="button" data-account-action="${action}"${disabled}>${text}</button>`;
  const buttons = (...html: string[]) => `<div class="acct-buttons">${html.join("")}</div>`;
  const status = account.credential
    ? `<p class="ds-hint" data-account-status>${esc(accountStatus(account, view.runners))}</p>`
    : "";
  const keyOpen = view.apiKey === account.id;
  const token = signInOf(account, view, "token");
  const keyLabel = account.auth === "api_key" ? "Replace API key" : "Use an API key";
  const agent = view.agents?.find(({ id }) => id === account.agent);
  const signIn = settingsRow(
    { label: "Sign-in" },
    `${buttons(
      !signInOf(account, view, "device") || !account.credential
        ? ""
        : button("sign-in", "Sign in again"),
      !signInOf(account, view, "api-key")
        ? ""
        : keyOpen
          ? button("api-key-cancel", "Cancel", "", "")
          : button("api-key", keyLabel),
      account.credential ? button("sign-out", "Sign out") : "",
    )}${status}`,
  );
  const secret = keyOpen
    ? apiKeyRow(account, view, busy)
    : view.google?.id === account.id
      ? googleRow(account, view, busy)
      : token
        ? tokenRow(account, view, busy)
        : "";
  const nameId = `account-name-${account.id}`;
  const nameDraft = view.rowError?.id === account.id ? view.rowError.renameDraft : undefined;
  const rename = `<form class="acct-form" data-account-rename><input id="${esc(nameId)}" name="label" required maxlength="80" autocomplete="off" value="${esc(nameDraft ?? account.label)}"${busy ? " readonly" : ""}><button class="btn compact" type="submit"${busy}>Save name</button></form>`;
  const extra = settingsChoice({
    kind: "checkbox",
    label: "Keep running on extra usage",
    defaultChecked: account.extraUsage,
    disabled: Boolean(busy),
    ...{ "data-account-action": "extra-usage" },
  });
  const off = account.enabled === false;
  return `<div class="acct-panel">${[
    settingsRow({ label: "Account name", controlId: nameId }, rename),
    signIn,
    secret,
    agent?.supports.extraUsage ? settingsRow({ label: "Extra usage" }, extra) : "",
    move && settingsRow({ label: "Run order" }, buttons(move)),
    settingsRow(
      { label: "Account" },
      buttons(
        button(off ? "enable" : "disable", off ? "Enable" : "Disable"),
        button("remove", "Remove", " danger"),
      ),
    ),
  ].join("")}</div>`;
}

function accountRow(account: CentralAccount, index: number, count: number, view: AccountsView) {
  const label = esc(account.label);
  const busy = view.busy ? " disabled" : "";
  const rank =
    count > 1
      ? `<span class="sr-only" data-account-rank aria-label="Priority ${index + 1} of ${count}">${index + 1}</span>`
      : "";
  const role = count < 2 ? "" : index === 0 ? "Used first" : "Duplicate: remove it";
  const roleLine = role ? `<p class="ds-hint" data-account-role>${esc(role)}</p>` : "";
  const status = view.canManage ? "" : accountStatus(account, view.runners);
  const statusLine = status ? `<p class="ds-hint" data-account-status>${esc(status)}</p>` : "";
  const error =
    view.rowError?.id === account.id
      ? `<p class="acct-message acct-error" role="alert" data-account-error>${esc(view.rowError.message)}</p>`
      : "";
  if (view.agents && !view.agents.some(({ id }) => id === account.agent)) {
    const remove = view.canManage
      ? `<button class="btn compact danger" type="button" data-account-action="remove"${busy}>Remove</button>`
      : "";
    const row = gridRow(
      { className: "acct-row", id: `account-row-${account.id}`, tabIndex: -1 },
      `<strong>${label}</strong><span class="acct-detail">Agent not installed</span><span></span><div class="acct-manage">${remove}</div>`,
    );
    return `<li class="acct-item" data-account-id="${esc(account.id)}">${row}${error}${view.canManage && view.removing === account.id ? confirmation(account, view, busy) : ""}</li>`;
  }
  const expiry =
    account.health === "expiring" && account.credential?.expiresAt
      ? `<p class="ds-hint">Token valid until ${new Date(account.credential.expiresAt).toLocaleDateString()}</p>`
      : "";
  const detail =
    account.enabled === false
      ? '<p class="ds-hint">Runs skip this account</p>'
      : `${expiry}${nextAction(account, view, busy)}${accountUsage(account)}`;
  const open = view.canManage && view.open === account.id;
  const manage = view.canManage
    ? `<button class="btn compact" type="button" data-account-manage data-account-action="${open ? "close" : "open"}" aria-expanded="${open}" aria-label="${open ? "Close" : "Manage"} ${label}">${open ? "Close" : "Manage"}</button>`
    : "";
  const duplicateRemove =
    index > 0 && view.canManage && !open
      ? `<button class="btn compact danger" type="button" data-account-action="remove"${busy}>Remove</button>`
      : "";
  const move =
    view.canManage && count > 1
      ? `<button class="btn compact" type="button" data-account-action="up" aria-label="Move ${label} up"${index === 0 ? " disabled" : busy}>${UP}</button><button class="btn compact" type="button" data-account-action="down" aria-label="Move ${label} down"${index === count - 1 ? " disabled" : busy}>${DOWN}</button>`
      : "";
  const row = gridRow(
    {
      className: "acct-row",
      id: `account-row-${account.id}`,
      tabIndex: -1,
      draggable: view.canManage && count > 1 ? true : undefined,
      role: "group",
      "aria-label": account.label,
    },
    `<div class="acct-title">${rank}<strong>${label}</strong>${usageUpdated(account)}${roleLine}${duplicateRemove}${statusLine}</div><div class="acct-detail">${detail}</div>${accountBadge(account)}<div class="acct-manage">${manage}</div>`,
  );
  const panel =
    open || [view.confirm, view.removing, view.apiKey, view.google?.id].includes(account.id);
  return `<li class="acct-item" data-account-id="${esc(account.id)}">${row}${error}${view.canManage && panel ? accountPanel(account, view, busy, move) : ""}</li>`;
}

export function renderAgentAccountSettings(view: AccountsView): string {
  const message = view.error
    ? `<p class="acct-message acct-error" role="alert">${esc(view.error)}</p>`
    : view.busy
      ? `<p class="acct-message" role="status">${esc(view.busy)}</p>`
      : "";
  if (!view.accounts)
    return `<section class="acct-page">${agentAccountsHeader()}${message}</section>`;
  const { accounts } = view;
  const agents = view.agents ?? [];
  const removed = new Set(accounts.map(({ agent }) => agent));
  for (const { id } of agents) removed.delete(id);
  const groups = [...agents, ...Array.from(removed, (id) => ({ id, signIns: null }))]
    .map(({ id, signIns }) => {
      const rows = accounts.filter((account) => account.agent === id);
      const note = view.offAgents?.includes(id)
        ? "Off for this workspace"
        : !view.agents
          ? ""
          : !signIns
            ? "This agent is not installed. Its saved accounts cannot run."
            : signIns.length
              ? ""
              : "This agent doesn't use member accounts.";
      if (!rows.length && !note) return "";
      const list = rows.length
        ? `<ol class="acct-list" data-agent-group="${esc(id)}">${rows.map((row, index) => accountRow(row, index, rows.length, view)).join("")}</ol>`
        : "";
      return `<section class="acct-group">${settingsSection(agentName(agents, id))}${note && `<p class="acct-message">${note}</p>`}${list}</section>`;
    })
    .join("");
  const addable = agents.filter(
    ({ id, signIns }) =>
      signIns.length &&
      !view.offAgents?.includes(id) &&
      !accounts.some(({ agent }) => agent === id),
  );
  const options = addable.map(
    ({ id, label }) => `<option value="${esc(id)}">${esc(label)}</option>`,
  );
  const auth = authChoice(addable[0]);
  const add =
    view.canManage && options.length
      ? `<details id="agent-account-add" class="acct-add"${view.accounts.length ? "" : " open"}><summary class="btn compact">Add account</summary><form data-account-add class="acct-add-form ds-controls"><label class="field"><span>Agent</span><select name="agent">${options.join("")}</select></label><label class="field"><span>Sign in with</span><select name="auth"${auth.only ? " disabled" : ""}><option value="subscription">Subscription</option><option value="api_key"${auth.value === "api_key" ? " selected" : ""}>API key</option></select></label><label class="field"><span>Account name</span><input name="label" required maxlength="80" autocomplete="off" placeholder="Work"></label><div class="acct-buttons"><button class="btn compact primary" type="submit"${view.busy ? " disabled" : ""}>Add account</button><button class="btn compact" type="button" data-account-add-cancel>Cancel</button></div></form></details>`
      : "";
  const wide = view.accounts.some((account) => accountState(account)[1].length > 10);
  return `<section class="acct-page${wide ? " acct-status-wide" : ""}">${agentAccountsHeader(add)}${message}${!view.agents || agents.length ? "" : addAgentNotice(view.admin === true)}${groups || (agents.length ? '<p class="acct-message">No agent accounts yet.</p>' : "")}</section>`;
}

export function createAgentAccountSettings(): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let dragged: string | null = null;
  let view: AccountsView = {
    canManage: false,
    accounts: null,
    agents: null,
    runners: null,
    busy: null,
    error: null,
    confirm: null,
  };
  const paint = () => {
    if (root) renderMarkup(root, renderAgentAccountSettings(view));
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
    const [listing, installed, listed] = await Promise.all([
      request<{
        canManage: boolean;
        admin?: boolean;
        googleNotice?: { text: string; url: string };
        accounts: CentralAccount[];
        offAgents?: string[];
      }>("/api/runners/agent-accounts"),
      loadAgents(engine!),
      Promise.all([
        request<{ userId: string }>("/api/auth/session"),
        request<{ runners: { id: string; name: string; ownerUserId: string }[] }>("/api/runners"),
      ]).catch((error) => {
        journalCaught(error, "agent-account-settings.load.runners", null);
        return null;
      }),
    ]);
    view.canManage = listing.canManage;
    view.admin = listing.admin === true;
    view.googleNotice = listing.googleNotice;
    view.accounts = listing.accounts;
    view.offAgents = listing.offAgents ?? [];
    view.agents = installed?.agents ?? view.agents;
    view.runners = listed
      ? Object.fromEntries(
          listed[1].runners.flatMap((runner) =>
            runner.ownerUserId === listed[0].userId ? [[runner.id, runner.name]] : [],
          ),
        )
      : null;
    if (!listed) view.error = "Your runners could not be loaded. Reload to try again.";
    if (!installed) view.error = UNREADABLE_AGENTS;
  };
  const run = async (
    busy: string,
    change?: () => Promise<void>,
    id?: string,
    renameDraft?: string,
  ) => {
    if (!engine || (view.busy && change)) return;
    Object.assign(view, { busy, error: null, confirm: null, removing: null, rowError: null });
    paint();
    try {
      await change?.();
      await load();
    } catch (error) {
      journalCaught(error, "agent-account-settings.run", null);
      const message = error instanceof Error ? error.message : "Try again.";
      const status = (error as { status?: number }).status;
      if (
        id &&
        ((status === 403 && NOT_YOURS.has(message)) ||
          view.apiKey === id ||
          view.google?.id === id ||
          renameDraft !== undefined)
      )
        view.rowError = { id, message, renameDraft };
      else view.error = message;
    }
    view.busy = null;
    paint();
  };
  const reorder = (id: string, to: (ids: string[]) => number) => {
    const account = view.accounts?.find((entry) => entry.id === id);
    if (!account) return;
    const ids = view.accounts!.flatMap((entry) =>
      entry.agent === account.agent ? [entry.id] : [],
    );
    const target = to(ids);
    if (target < 0 || target >= ids.length) return;
    ids.splice(ids.indexOf(id), 1);
    ids.splice(target, 0, id);
    void run(
      "Saving the order…",
      () => request("/api/runners/agent-accounts/order", "PUT", { agent: account.agent, ids }),
      id,
    );
  };
  const signIn = async (id: string) => {
    const account = view.accounts?.find((entry) => entry.id === id);
    if (!account) return;
    if (!signInOf(account, view, "device")) return;
    const name = agentName(view.agents!, account.agent);
    openAgentDeviceDialog(
      name,
      name,
      account.label,
      <T>(method: string) =>
        request<T>(`/api/runners/agent-accounts/${encodeURIComponent(id)}/device`, method),
      () => void run("Loading agent accounts…"),
    );
  };
  const googleStart = async (id: string) => {
    const started = await request<{ url: string }>(
      `/api/runners/agent-accounts/${encodeURIComponent(id)}/google-sign-in`,
      "POST",
    );
    view.google = { id, url: started.url };
  };
  const click = (event: Event) => {
    if ((event.target as Element).closest("[data-account-add-cancel]")) {
      const add = root?.querySelector("#agent-account-add");
      add?.querySelector("form")?.reset();
      add?.querySelector('[name="agent"]')?.dispatchEvent(new Event("change", { bubbles: true }));
      add?.removeAttribute("open");
      add?.querySelector<HTMLElement>("summary")?.focus();
      return;
    }
    const control = (event.target as Element).closest<HTMLElement>("[data-account-action]");
    const id = control?.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
    if (!control || !id) return;
    const action = control.dataset.accountAction;
    if (action === "up" || action === "down")
      reorder(id, (ids) => ids.indexOf(id) + (action === "up" ? -1 : 1));
    else if (action === "extra-usage")
      void run(
        "Saving extra usage…",
        () =>
          request(`/api/runners/agent-accounts/${encodeURIComponent(id)}/extra-usage`, "PUT", {
            extraUsage: (control as HTMLInputElement).checked,
          }),
        id,
      );
    else if (action === "open" || action === "close") {
      Object.assign(view, {
        open: action === "close" ? null : id,
        apiKey: null,
        confirm: null,
        removing: null,
        rowError: null,
      });
      paint();
      const row = [...(root?.querySelectorAll<HTMLElement>("[data-account-id]") ?? [])].find(
        (entry) => entry.dataset.accountId === id,
      );
      (
        row?.querySelector<HTMLElement>(".acct-first input") ??
        row?.querySelector<HTMLElement>(
          `[data-account-action="${action === "open" ? "close" : "open"}"]`,
        )
      )?.focus();
    } else if (action === "api-key" || action === "api-key-cancel") {
      view.apiKey = action === "api-key" ? id : null;
      view.open = id;
      view.rowError = null;
      paint();
      root?.querySelector<HTMLInputElement>("[data-account-api-key] input")?.focus();
    } else if (action === "google" || action === "google-cancel") {
      view.google = action === "google" ? { id, url: null } : null;
      view.open = action === "google" ? id : view.open;
      view.rowError = null;
      if (
        action === "google" &&
        view.accounts?.find((entry) => entry.id === id)?.googleTermsAccepted
      )
        void run("Starting Google sign-in…", () => googleStart(id), id);
      else paint();
    } else if (action === "google-accept")
      void run(
        "Recording the acceptance…",
        async () => {
          await request(
            `/api/runners/agent-accounts/${encodeURIComponent(id)}/google-terms`,
            "POST",
          );
          await googleStart(id);
        },
        id,
      );
    else if (action === "sign-in") void run("Starting sign-in…", () => signIn(id), id);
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
      void run(
        "Removing the account…",
        () => request(`/api/runners/agent-accounts/${encodeURIComponent(id)}`, "DELETE"),
        id,
      );
    else if (action === "enable" || action === "disable")
      void run(
        action === "enable" ? "Enabling the account…" : "Disabling the account…",
        () =>
          request(`/api/runners/agent-accounts/${encodeURIComponent(id)}/enabled`, "PUT", {
            enabled: action === "enable",
          }),
        id,
      );
    else if (action === "sign-out-confirm")
      void run(
        "Signing out everywhere…",
        () => request(`/api/runners/agent-accounts/${encodeURIComponent(id)}/credential`, "DELETE"),
        id,
      );
  };
  const submit = (event: Event) => {
    const form = event.target as HTMLFormElement;
    if (form.matches("[data-account-rename]")) {
      event.preventDefault();
      const id = form.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
      const draft = form.querySelector<HTMLInputElement>("input")!.value;
      const label = draft.trim();
      if (id && label)
        void run(
          "Saving the name…",
          () =>
            request(`/api/runners/agent-accounts/${encodeURIComponent(id)}`, "PATCH", { label }),
          id,
          draft,
        );
      return;
    }
    if (form.matches("[data-account-token]")) {
      event.preventDefault();
      const id = form.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
      const input = form.querySelector<HTMLInputElement>("input")!;
      const token = input.value.trim();
      input.value = "";
      if (id && token)
        void run(
          "Checking the token…",
          () =>
            request(`/api/runners/agent-accounts/${encodeURIComponent(id)}/token`, "PUT", {
              token,
            }),
          id,
        );
      return;
    }
    if (form.matches("[data-google-address]")) {
      event.preventDefault();
      const id = form.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
      const address = form.querySelector<HTMLInputElement>("input")!.value.trim();
      if (id && address)
        void run(
          "Finishing Google sign-in…",
          async () => {
            await request(
              `/api/runners/agent-accounts/${encodeURIComponent(id)}/google-sign-in`,
              "PUT",
              { address },
            );
            view.google = null;
          },
          id,
        );
      return;
    }
    if (form.matches("[data-account-api-key]")) {
      event.preventDefault();
      const id = form.closest<HTMLElement>("[data-account-id]")?.dataset.accountId;
      const input = form.querySelector<HTMLInputElement>("input")!;
      const key = input.value.trim();
      input.value = "";
      if (id && key)
        void run(
          "Checking the key…",
          async () => {
            await request(`/api/runners/agent-accounts/${encodeURIComponent(id)}/api-key`, "PUT", {
              key,
            });
            view.apiKey = null;
          },
          id,
        );
      return;
    }
    if (!form.matches("[data-account-add]")) return;
    event.preventDefault();
    const agent = form.querySelector<HTMLSelectElement>('select[name="agent"]')!.value;
    const auth = form.querySelector<HTMLSelectElement>('select[name="auth"]')!.value;
    const label = form.querySelector<HTMLInputElement>("input")!.value.trim();
    if (label)
      void run("Adding the account…", async () => {
        const created = await request<{ id: string }>("/api/runners/agent-accounts", "POST", {
          agent,
          label,
        });
        root?.querySelector("#agent-account-add")?.removeAttribute("open");
        view.open = created.id;
        if (auth === "api_key") view.apiKey = created.id;
      });
  };
  const dragstart = (event: Event) => {
    dragged =
      (event.target as Element).closest<HTMLElement>("[data-account-id]")?.dataset.accountId ??
      null;
  };
  const dragover = (event: Event) => {
    if (dragged && (event.target as Element).closest("[data-account-id]")) event.preventDefault();
  };
  const drop = (event: Event) => {
    const over = (event.target as Element).closest<HTMLElement>("[data-account-id]")?.dataset
      .accountId;
    const from = dragged;
    dragged = null;
    if (!from || !over || from === over) return;
    event.preventDefault();
    reorder(from, (ids) => (ids.includes(over) ? ids.indexOf(over) : -1));
  };
  const change = (event: Event) => {
    const select = event.target as HTMLSelectElement;
    if (!select.matches('[data-account-add] select[name="agent"]')) return;
    const auth = select.form!.querySelector<HTMLSelectElement>('select[name="auth"]')!;
    const choice = authChoice(view.agents?.find((agent) => agent.id === select.value));
    auth.disabled = choice.only;
    if (choice.only) auth.value = choice.value;
  };
  const listeners = { click, change, submit, dragstart, dragover, drop };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      for (const [name, listener] of Object.entries(listeners))
        root?.removeEventListener(name, listener);
      if (engine !== nextEngine)
        view = { ...view, accounts: null, error: null, confirm: null, open: null };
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
