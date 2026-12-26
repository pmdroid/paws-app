import type { InstalledAgent } from "../agents";
import { addAgentNotice, agentName, installedName, loadAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { routeHref } from "./route";
import { settingsStatus } from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

const states = {
  ready: ["ok", "Ready"],
  missing: ["attention", "Missing"],
  refused: ["bad", "Refused"],
  "used-up": ["bad", "No credit left"],
} as const;
const hints = {
  ready: "Paws never shows a saved key.",
  missing: "Paste an API key from the provider. Paws checks it before saving.",
  refused: "The provider refused this key. Replace it to resume the waiting work.",
  "used-up": "Add credit with the provider and save the key again, or replace it.",
};
const BEFORE_SWITCHING =
  "All members' new work will use the workspace's keys. Work that already started keeps its account. Set a spending limit with each provider first.";

type View = {
  payer: "member" | "workspace";
  machines: boolean;
  agents: readonly InstalledAgent[] | null;
  keys: { agent: string; required: boolean; state: keyof typeof states }[];
};

const isRemoved = (view: View, id: string) =>
  view.agents !== null && !view.agents.some((agent) => agent.id === id);

function keyRow(view: View, { agent, state }: View["keys"][number], editing: boolean) {
  const name = agentName(view.agents ?? [], agent);
  const removed = isRemoved(view, agent);
  const [tone, label] = states[state];
  const id = "workspace-key-" + agent;
  const button = (action: string, text: string) =>
    `<button type="button" class="btn compact" data-action="${action}" data-agent="${esc(agent)}" aria-label="${text} the ${esc(name)} key">${text}</button>`;
  if (removed)
    return settingsRow(
      {
        label: installedName(view.agents, agent) + " API key",
        hint:
          state === "missing"
            ? "Add this agent again or choose another one for the work."
            : state === "ready"
              ? "The saved key is kept and works again when the agent is added."
              : "The saved key no longer works. Remove it, or replace it once the agent is added again.",
      },
      settingsStatus("attention", "Not installed") +
        (state === "missing" ? "" : ` ${button("remove", "Remove")}`),
    );
  const controls =
    state === "missing" || editing
      ? `<form data-agent="${esc(agent)}"><input id="${esc(id)}" type="password" autocomplete="new-password" spellcheck="false" maxlength="512" required> <button type="submit" class="btn compact">Save key</button>${editing ? " " + button("cancel", "Cancel") : ""}</form>`
      : `<div class="settings-buttons">${button("replace", "Replace")}${button("remove", "Remove")}</div>`;
  return settingsRow(
    {
      label: name + " API key",
      hint: hints[state],
      ...(state === "missing" || editing ? { controlId: id } : {}),
    },
    settingsStatus(tone, label) + " " + controls,
  );
}

function missingLine(view: View) {
  const missing = view.keys
    .filter((key) => key.required && (key.state !== "ready" || isRemoved(view, key.agent)))
    .map((key) => {
      const name = agentName(view.agents ?? [], key.agent);
      return isRemoved(view, key.agent) ? `the ${name} agent` : `a working ${name} key`;
    });
  if (!view.keys.some((key) => key.required)) missing.push("an agent chosen for work");
  if (!view.machines) missing.push("a VM host or a cloud provider");
  return missing.length ? `Still needed: ${missing.join(", ")}.` : "";
}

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
  ${settingsSection("Workspace keys")}
  ${view.agents?.length === 0 ? addAgentNotice(true) : ""}${view.keys.map((key) => keyRow(view, key, key.agent === editing)).join("")}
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
  const nameOf = (agent: string) => agentName(view?.agents ?? [], agent);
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
    const button = (event.target as Element).closest<HTMLElement>("[data-action]");
    const action = button?.dataset.action;
    const agent = button?.dataset.agent;
    if (action === "retry") void run(() => load());
    if (action === "cancel") paint();
    if (action === "replace" && agent) {
      paint("", false, agent);
      root.querySelector<HTMLInputElement>("#workspace-key-" + agent)?.focus();
    }
    if (
      action === "remove" &&
      agent &&
      confirm(
        `Remove the workspace's ${nameOf(agent)} key? Work that the workspace pays for waits until you add another.`,
      )
    )
      void change(
        () => call(`/api/runners/agent-accounts/workspace-keys/${agent}`, "DELETE"),
        `${nameOf(agent)} key removed.`,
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
    const agent = (event.target as HTMLElement).dataset.agent!;
    const input = root.querySelector<HTMLInputElement>("#workspace-key-" + agent)!;
    const key = input.value.trim();
    input.value = "";
    void change(
      () => call(`/api/runners/agent-accounts/workspace-keys/${agent}`, "PUT", { key }),
      `${nameOf(agent)} key saved.`,
      agent,
    );
  };
  void run(() => load());
}
