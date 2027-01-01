import type { InstalledAgent } from "../agents";
import { addAgentNotice, loadAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import {
  accountPlugins,
  providerKeyInput,
  providerKeyRow,
  type ProviderKey,
} from "./provider-keys";
import { routeHref } from "./route";
import { settingsStatus } from "./settings-markup";
import { setPersonalAgents, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

const BEFORE_SWITCHING =
  "All members' new work will use the workspace's keys. Work that already started keeps its account. Set a spending limit with each provider first.";

const BEFORE_LETTING_MEMBERS_PAY =
  "If you let members pay, work that already started keeps the workspace's keys. If a key stops working, that work goes on with the member's own account once they sign in.";

const SIGN_INS_REMOVED =
  "Members' own agent sign-ins are removed once their running work ends. If you switch back, they sign in again.";

const NO_PROVIDER = `<p class="settings-empty">No provider is installed. <a href="${routeHref({ view: "workspace", page: "plugins" })}">Add a provider</a>.</p>`;

type View = {
  payer: "member" | "workspace";
  machines: boolean;
  agents: readonly InstalledAgent[] | null;
  keys: ProviderKey[];
};

function missingLine(view: View) {
  const missing: string[] = [];
  if (!view.keys.some((key) => key.state === "ready")) missing.push("a working provider key");
  if (!view.machines) missing.push("a VM host or a cloud provider");
  return missing.length ? `Still needed: ${missing.join(" and ")}.` : "";
}

function confirmation() {
  return `<div role="alert">${settingsRow(
    { label: "Let the workspace pay?", hint: SIGN_INS_REMOVED },
    `<div class="acct-buttons"><button type="button" class="btn compact primary" data-action="confirm">Let the workspace pay</button><button type="button" class="btn compact" data-action="cancel">Cancel</button></div>`,
  )}</div>`;
}

function markup(view: View, editing: string | null, confirming: boolean) {
  const workspace = view.payer === "workspace";
  const missing = missingLine(view);
  const note = missing || (workspace ? BEFORE_LETTING_MEMBERS_PAY : BEFORE_SWITCHING);
  const action = workspace
    ? `<button type="button" class="btn compact" data-action="member">Let members pay</button>`
    : `<button type="button" class="btn compact" data-action="workspace" ${missing ? "disabled" : ""}>Let the workspace pay</button>`;
  return `<fieldset class="settings-agents" data-workspace-status="${workspace ? "Workspace pays" : "Members pay"}" data-workspace-tone="mute" data-workspace-detail="${view.machines ? "VMs ready" : "VMs not set up"}">
  ${settingsSection("Payment responsibility")}
  ${
    confirming
      ? confirmation()
      : settingsRow(
          {
            label: workspace ? "The workspace pays" : "Each member pays",
            help: workspace
              ? "New work uses the workspace's keys. Members need no agent account."
              : "Work runs on the agent account of the person who asked for it.",
          },
          action + (note ? `<p class="ds-hint">${esc(note)}</p>` : ""),
        )
  }
  ${settingsRow(
    { label: "Machines", help: "Work the workspace pays for runs only in issue VMs." },
    view.machines
      ? settingsStatus("ok", "Ready")
      : `${settingsStatus("attention", "Not set up")} <a class="btn compact" href="${routeHref({ view: "workspace", page: "virtual-machines" })}">Set up VMs</a>`,
  )}
  ${settingsSection("Workspace keys")}
  ${view.agents?.length === 0 ? addAgentNotice(true) : ""}${view.keys.map((key) => providerKeyRow(key, key.name === editing)).join("")}${view.keys.length ? "" : NO_PROVIDER}${accountPlugins(view.agents, view.keys)}
  </fieldset>`;
}

/* Invariant: The provider page can edit only its own workspace key. Only Accounts & payment can change who pays. */
function providerMarkup(view: View, provider: string, editing: string | null) {
  const shared = view.payer === "workspace";
  const key = view.keys.find((entry) => entry.name === provider);
  const plans =
    view.agents
      ?.flatMap((agent) =>
        agent.signIns
          .filter((method) => method.provider === provider)
          .map(({ label, description }) =>
            settingsRow({ label, help: description }, esc(agent.label)),
          ),
      )
      .join("") ?? '<p role="alert">Could not load sign-in methods.</p>';
  const billing = key?.key
    ? settingsRow(
        { label: key.key.label, help: key.key.description },
        shared ? "Workspace" : "Personal",
      )
    : "";
  const editor = !shared
    ? ""
    : key?.key
      ? providerKeyRow(key, editing === provider)
      : '<p class="ds-hint">Workspace payment requires a provider that accepts API keys.</p>';
  return `<fieldset class="settings-agents">${plans + billing + editor || "<p>No sign-in methods available.</p>"}</fieldset>`;
}

export function mountWorkPayer(root: HTMLElement, engine: string, provider?: string) {
  const reader = workspaceReader();
  if (!settingsAreEditable()) return;
  if (root.dataset.reader === reader && root.dataset.engine === engine) return;
  root.dataset.reader = reader;
  root.dataset.engine = engine;
  const current = () =>
    root.isConnected &&
    root.dataset.reader === reader &&
    root.dataset.engine === engine &&
    workspaceReader() === reader &&
    settingsAreEditable();
  let view: View | undefined;
  let busy = false;
  let known: View["agents"] = null;
  const nameOf = (name: string) => view?.keys.find((key) => key.name === name)?.label ?? name;
  const keyPath = (name: string) =>
    `/api/runners/agent-accounts/workspace/provider-keys/${encodeURIComponent(name)}`;
  const paint = (
    message = "",
    failed = false,
    editing: string | null = null,
    confirming = false,
  ) => {
    if (!current()) return;
    renderMarkup(
      root,
      (view
        ? provider
          ? providerMarkup(view, provider, editing)
          : markup(view, editing, confirming)
        : '<button type="button" class="btn" data-action="retry">Retry loading who pays</button>') +
        `<p role="${failed ? "alert" : "status"}">${esc(message)}</p>`,
      { preserveEdits: false },
    );
  };
  const call = async (path: string, method = "GET", body?: unknown) => {
    const response = await fetch(new URL(path, engine), {
      method,
      cache: "no-store",
      redirect: "error",
      ...(method === "GET"
        ? {}
        : {
            headers: {
              "content-type": "application/json",
              "x-paws-csrf": readCsrfToken(document),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
    });
    const data = (await response.json()) as { error?: string; changed?: boolean };
    return { ok: response.ok, data };
  };
  async function load(message = "", failed = false, editing: string | null = null) {
    const [{ ok, data }, listed] = await Promise.all([
      call("/api/runners/agent-accounts/payer"),
      loadAgents(engine),
    ]);
    known = listed?.agents ?? known;
    view =
      ok && Array.isArray((data as View).keys) ? { ...(data as View), agents: known } : undefined;
    if (current() && view && !provider)
      setPersonalAgents(view.payer === "member", known?.length ? true : undefined);
    paint(view ? message : (data.error ?? "Could not load who pays."), failed || !view, editing);
  }
  async function run(work: () => Promise<void>) {
    if (busy || !current()) return;
    busy = true;
    const lock = root.querySelector("fieldset");
    if (lock) lock.disabled = true;
    try {
      await work();
    } catch {
      view = undefined;
      paint("Could not reach Paws. Try again.", true);
    } finally {
      busy = false;
    }
  }
  const change = (
    request: () => ReturnType<typeof call>,
    done: string,
    editing: string | null = null,
  ) =>
    run(async () => {
      const { ok, data } = await request();
      if (ok) return load(done);
      if (data.changed)
        return load("Another admin changed who pays or a key. Review the latest settings first.");
      return load(data.error ?? "Could not save. Try again.", true, editing);
    });
  root.onclick = (event) => {
    const button = (event.target as Element).closest<HTMLElement>(
      "[data-action], [data-key-action]",
    );
    const action = button?.dataset.action;
    const keyAction = button?.dataset.keyAction;
    const name = button?.dataset.provider;
    if (action === "retry") void run(() => load());
    if (provider && (name !== provider || view?.payer !== "workspace" || action)) return;
    if (keyAction === "check" && name)
      void change(
        () => call(keyPath(name) + "/check", "POST"),
        `${nameOf(name)} accepted the saved key.`,
      );
    if (keyAction === "cancel") paint();
    if ((keyAction === "replace" || keyAction === "add") && name) {
      paint("", false, name);
      root.querySelector<HTMLInputElement>(`#${CSS.escape(providerKeyInput(name))}`)?.focus();
    }
    if (
      keyAction === "remove" &&
      name &&
      confirm(
        `Remove the workspace's ${nameOf(name)} key? ${
          view?.payer === "member"
            ? "Work that still uses it goes on with the member's own account once they sign in."
            : "Work that uses it waits until you save another."
        }`,
      )
    )
      void change(() => call(keyPath(name), "DELETE"), `${nameOf(name)} key removed.`);
    if (action === "workspace" || action === "cancel") {
      paint("", false, null, action === "workspace");
      const next = action === "workspace" ? "cancel" : "workspace";
      root.querySelector<HTMLElement>(`[data-action="${next}"]`)?.focus();
      return;
    }
    if (action !== "confirm" && action !== "member") return;
    const payer = action === "confirm" ? "workspace" : "member";
    void change(
      () => call("/api/runners/agent-accounts/payer", "PUT", { payer, from: view?.payer }),
      payer === "workspace"
        ? "The workspace pays for new work."
        : "Members pay for new work with their own accounts.",
    );
  };
  root.onsubmit = (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const name = form.dataset.providerKey!;
    if (provider && (name !== provider || view?.payer !== "workspace")) return;
    const input = form.querySelector<HTMLInputElement>("input")!;
    const key = input.value.trim();
    input.value = "";
    void change(() => call(keyPath(name), "PUT", { key }), `${nameOf(name)} key saved.`, name);
  };
  void run(() => load());
}
