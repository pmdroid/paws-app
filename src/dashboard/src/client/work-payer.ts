import type { InstalledAgent } from "../agents";
import { addAgentNotice, agentName, loadAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { OLD_KEY_NOTE, providerKeyInput, providerKeyRow, type ProviderKey } from "./provider-keys";
import { routeHref } from "./route";
import { settingsStatus } from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

const BEFORE_SWITCHING =
  "All members' new work will use the workspace's keys. Work that already started keeps its account. Set a spending limit with each provider first.";

const NO_PROVIDER = `<p class="settings-empty">No provider is installed. <a href="${routeHref({ view: "workspace", page: "plugins" })}">Add a provider</a>.</p>`;

type View = {
  payer: "member" | "workspace";
  machines: boolean;
  agents: readonly InstalledAgent[] | null;
  keys: ProviderKey[];
  oldKeys: { id: string; agent: string; createdAt: number }[];
};

function missingLine(view: View) {
  const missing: string[] = [];
  if (!view.keys.some((key) => key.state === "ready")) missing.push("a working provider key");
  if (!view.machines) missing.push("a VM host or a cloud provider");
  return missing.length ? `Still needed: ${missing.join(" and ")}.` : "";
}

const oldKeyRow = (view: View, { id, agent, createdAt }: View["oldKeys"][number]) => {
  const label = `${agentName(view.agents ?? [], agent)} key added ${new Date(createdAt).toLocaleDateString()}`;
  return settingsRow(
    { label, hint: OLD_KEY_NOTE },
    `<button type="button" class="btn compact" data-key-action="remove-old" data-account="${esc(id)}" aria-label="Remove the ${esc(label)}">Remove</button>`,
  );
};

function markup(view: View, editing: string | null) {
  const workspace = view.payer === "workspace";
  const missing = missingLine(view);
  const note = missing || (workspace ? "" : BEFORE_SWITCHING);
  const action = workspace
    ? `<button type="button" class="btn compact" data-action="member">Let members pay</button>`
    : `<button type="button" class="btn compact" data-action="workspace" ${missing ? "disabled" : ""}>Let the workspace pay</button>`;
  return `<fieldset class="settings-agents">
  ${settingsSection("Who pays")}
  ${settingsRow(
    {
      label: workspace ? "The workspace pays" : "Each member pays",
      hint: workspace
        ? "New work uses the workspace's keys. Members need no agent account."
        : "Work runs on the agent account of the person who asked for it.",
    },
    action + (note ? `<p class="ds-hint">${esc(note)}</p>` : ""),
  )}
  ${settingsRow(
    { label: "Machines", hint: "Work the workspace pays for runs only in issue VMs." },
    view.machines
      ? settingsStatus("ok", "Ready")
      : `${settingsStatus("attention", "Not set up")} <a class="btn compact" href="${routeHref({ view: "workspace", page: "issue-vms" })}">Set up VMs</a>`,
  )}
  ${settingsSection("Providers")}
  ${view.agents?.length === 0 ? addAgentNotice(true) : ""}${view.keys.map((key) => providerKeyRow(key, key.name === editing)).join("")}${view.keys.length ? "" : NO_PROVIDER}${view.oldKeys.map((key) => oldKeyRow(view, key)).join("")}
  </fieldset>`;
}

export function mountWorkPayer(root: HTMLElement, engine: string) {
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
  const paint = (message = "", failed = false, editing: string | null = null) => {
    if (!current()) return;
    renderMarkup(
      root,
      (view
        ? markup(view, editing)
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
    view = ok ? { ...(data as View), agents: known } : undefined;
    paint(ok ? message : (data.error ?? "Could not load who pays."), failed || !ok, editing);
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
    const old = button?.dataset.account;
    if (action === "retry") void run(() => load());
    if (keyAction === "cancel") paint();
    if (keyAction === "replace" && name) {
      paint("", false, name);
      root.querySelector<HTMLInputElement>(`#${CSS.escape(providerKeyInput(name))}`)?.focus();
    }
    if (
      keyAction === "remove" &&
      name &&
      confirm(
        `Remove the workspace's ${nameOf(name)} key? Work that uses it waits until you save another.`,
      )
    )
      void change(() => call(keyPath(name), "DELETE"), `${nameOf(name)} key removed.`);
    if (keyAction === "remove-old" && old && confirm("Remove this old key? Nothing uses it."))
      void change(
        () => call(`/api/runners/agent-accounts/${encodeURIComponent(old)}`, "DELETE"),
        "Old key removed.",
      );
    if (action !== "workspace" && action !== "member") return;
    if (action === "workspace" && !confirm(BEFORE_SWITCHING)) return;
    void change(
      () => call("/api/runners/agent-accounts/payer", "PUT", { payer: action, from: view?.payer }),
      action === "workspace"
        ? "The workspace pays for new work."
        : "Members pay for new work with their own accounts.",
    );
  };
  root.onsubmit = (event) => {
    event.preventDefault();
    const form = event.target as HTMLFormElement;
    const name = form.dataset.providerKey!;
    const input = form.querySelector<HTMLInputElement>("input")!;
    const key = input.value.trim();
    input.value = "";
    void change(() => call(keyPath(name), "PUT", { key }), `${nameOf(name)} key saved.`, name);
  };
  void run(() => load());
}
