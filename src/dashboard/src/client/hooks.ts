import type { InstalledAgent } from "../agents";
import { journalCaught } from "../journal";
import {
  agentChoices,
  agentsWith,
  installedName,
  loadAgents,
  noAgentFor,
  refreshAgents,
} from "./agents";
import { renderMarkup } from "./theme";
import { esc } from "./format";
import { readCsrfToken } from "./csrf";
import { instructionsFeedback, instructionsLoading } from "./instructions-markup";
import { settingsNumber, settingsTable } from "./settings-markup";
import { settingsFold, settingsRow, settingsSection } from "./ui/design-markup";

export type HookEvent = "after_edit" | "before_shell" | "before_tool" | "stop" | "session_start";

export type WorkspaceHook = {
  id: string;
  event: HookEvent;
  matcher: string | null;
  command: string;
  timeoutSeconds: number;
  agents: string[];
  skill: string | null;
};

export type HookListing = {
  hooks: WorkspaceHook[];
  events: { id: HookEvent; label: string }[];
  skills: { name: string; agents: string[] }[];
  limit: number;
  limitBytes?: number;
  notice?: string;
  uploaded?: { skill: string; path: string; command: string };
};

type HookDraft = {
  event: HookEvent;
  matcher: string;
  command: string;
  timeout: string;
  skill: string;
  agents: string[];
};

export type HookView = {
  data: HookListing | null;
  agents?: readonly InstalledAgent[] | null;
  busy: string | null;
  error: string | null;
  notice: string | null;
  denied?: boolean;
  draft?: HookDraft;
};

const PATH = "/api/settings/hooks";

function hookCells(hook: WorkspaceHook, label: string, view: HookView): string[] {
  const details = [
    hook.matcher ? `Tools ${esc(hook.matcher)}` : "",
    hook.skill ? `Skill ${esc(hook.skill)}` : "",
    `${hook.timeoutSeconds}s timeout`,
  ].filter(Boolean);
  return [
    `<b>${esc(label)}</b>`,
    `<span class="mono">${esc(hook.command)}</span><p class="ds-hint">${details.join(" · ")}</p>`,
    esc(hook.agents.map((agent) => installedName(view.agents ?? null, agent)).join(", ")),
    `<button class="btn sm" type="button" data-hook="remove" data-id="${esc(hook.id)}"${view.busy !== null ? " disabled" : ""} aria-label="Remove hook ${esc(hook.command)}">Remove</button>`,
  ];
}

function addHookFold(view: HookView, data: HookListing): string {
  const draft: HookDraft = view.draft ?? {
    event: "after_edit",
    matcher: "",
    command: "",
    timeout: "60",
    skill: "",
    agents: agentsWith(view.agents, "hooks"),
  };
  const disabled = view.busy === null ? "" : " disabled";
  const megabytes = Math.round((data.limitBytes ?? 50 * 1024 * 1024) / (1024 * 1024));
  const skills = data.skills.length
    ? settingsRow(
        {
          label: "Script from a skill",
          controlId: "hook-skill",
          hint: "The command runs with $PAWS_SKILL_DIR set to the skill's installed folder.",
        },
        `<select id="hook-skill" name="hook-skill" aria-describedby="hook-skill-hint"><option value="">No skill</option>${data.skills.map((skill) => `<option value="${esc(skill.name)}"${draft.skill === skill.name ? " selected" : ""}>${esc(skill.name)}</option>`).join("")}</select>`,
      )
    : "";
  return settingsFold(
    { id: "hook-add", label: "Add a hook", value: "Run a command at a point in every new run" },
    `<form id="hook-add-form"><fieldset${disabled}>
      ${settingsRow(
        { label: "Event", controlId: "hook-event", hint: "When the command runs." },
        `<select id="hook-event" name="hook-event" aria-describedby="hook-event-hint">${data.events.map((event) => `<option value="${event.id}"${draft.event === event.id ? " selected" : ""}>${esc(event.label)}</option>`).join("")}</select>`,
      )}
      ${settingsRow(
        {
          label: "Command",
          controlId: "hook-command",
          hint: "Runs as the agent's user and never sees your secrets.",
        },
        `<input id="hook-command" name="hook-command" value="${esc(draft.command)}" placeholder="bun run fmt" autocapitalize="none" spellcheck="false" aria-describedby="hook-command-hint">`,
      )}
      ${settingsRow(
        {
          label: "Tool matcher",
          controlId: "hook-matcher",
          hint: "Only for a hook before a tool call. Empty matches every tool.",
        },
        `<input id="hook-matcher" name="hook-matcher" value="${esc(draft.matcher)}" placeholder="Edit|Write" autocapitalize="none" spellcheck="false" aria-describedby="hook-matcher-hint">`,
      )}
      ${settingsRow(
        { label: "Timeout", controlId: "hook-timeout", hint: "Stop the command after this long." },
        settingsNumber({
          id: "hook-timeout",
          name: "hook-timeout",
          value: draft.timeout,
          unit: "seconds",
          min: 1,
          max: 600,
          hint: "Default 60",
        }),
      )}
      ${skills}
      ${settingsRow(
        { label: "Agents", hint: "Only installed agents that can run hooks." },
        agentChoices(view.agents, "hooks", draft.agents),
      )}
      <div class="settings-fold-actions"><button class="btn primary" type="submit">Add hook</button><button class="btn" data-variant="ghost" type="button" data-hook="cancel">Cancel</button></div>
    </fieldset></form>
    <form id="hook-upload-form"><fieldset${disabled}>${settingsRow(
      {
        label: "Upload a hook script",
        controlId: "hook-upload",
        hint: `One executable script, up to ${megabytes} MB. Paws stores it as a skill and fills in the command above; review it, then add the hook.`,
      },
      '<input id="hook-upload" name="hook-upload" type="file" aria-describedby="hook-upload-hint">',
    )}</fieldset></form>`,
  );
}

export function renderHookSettings(view: HookView): string {
  if (view.denied) return "";
  const heading = settingsSection("Hooks");
  const data = view.data;
  if (!data)
    return `<section>${heading}${instructionsLoading(view.error, "Loading hooks…", "data-hook")}</section>`;
  const labels = new Map(data.events.map((event) => [event.id, event.label]));
  const table = settingsTable({
    label: "Hooks",
    columns: [
      { label: "Event" },
      { label: "Command" },
      { label: "Agents" },
      { label: "Actions", hidden: true, end: true },
    ],
    rows: data.hooks.map((hook) => ({
      cells: hookCells(hook, labels.get(hook.event) ?? hook.event, view),
    })),
    empty: "No hooks yet. Every run still gets Paws's Closeout hook.",
  });
  const lead = data.hooks.length
    ? `<p class="ds-hint">These run alongside Paws's own Closeout hook.</p>`
    : "";
  return `<section>${heading}<div class="settings-list">${table}${lead}${instructionsFeedback(view)}</div>${noAgentFor(view.agents, "hooks") || addHookFold(view, data)}</section>`;
}

async function hookRequest(
  engine: string,
  init: { method: "GET" } | { method: "POST"; body: unknown },
): Promise<HookListing> {
  const upload = init.method === "POST" && init.body instanceof FormData;
  const response = await fetch(new URL(PATH, engine), {
    method: init.method,
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(init.method === "POST" ? { "x-paws-csrf": readCsrfToken(document) } : {}),
      ...(init.method === "POST" && !upload ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.method === "POST"
      ? { body: upload ? (init.body as FormData) : JSON.stringify(init.body) }
      : {}),
  });
  const data = await response.json().catch((caughtError1) => {
    journalCaught(caughtError1, "hooks.hookRequest.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
      { cause: response.status },
    );
  return data as HookListing;
}

export function createHookSettings(): {
  mount(root: HTMLElement, engine: string | null): void;
} {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let generation = 0;
  let view: HookView = { data: null, busy: null, error: null, notice: null };
  const paint = () => {
    if (root) renderMarkup(root, renderHookSettings(view));
  };
  const close = () => {
    root?.querySelector("#hook-add")?.removeAttribute("open");
    paint();
    root?.querySelector<HTMLElement>("#hook-add > summary")?.focus();
  };
  const readDraft = (): HookDraft | undefined => {
    const form = root?.querySelector<HTMLFormElement>("#hook-add-form");
    if (!form) return view.draft;
    const field = (name: string) =>
      form.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`)?.value ?? "";
    return {
      event: (field("hook-event") || "after_edit") as HookEvent,
      matcher: field("hook-matcher"),
      command: field("hook-command"),
      timeout: field("hook-timeout"),
      skill: field("hook-skill"),
      agents: [...form.querySelectorAll<HTMLInputElement>('[name="hook-agent"]:checked')].map(
        (input) => input.value,
      ),
    };
  };
  const run = async (busy: string, body: unknown, reset = false) => {
    if (!engine) return;
    const started = generation;
    view.draft = readDraft();
    view.busy = busy;
    view.error = null;
    view.notice = null;
    paint();
    try {
      const [data, listed] = await Promise.all([
        hookRequest(engine, body === undefined ? { method: "GET" } : { method: "POST", body }),
        body === undefined ? loadAgents(engine) : null,
      ]);
      if (started !== generation) return;
      if (body === undefined) view.agents = listed?.agents ?? null;
      view.data = data;
      view.denied = false;
      view.notice = data.notice ?? null;
      if (data.uploaded) {
        const draft = view.draft ??
          readDraft() ?? {
            event: "after_edit",
            matcher: "",
            command: "",
            timeout: "60",
            skill: "",
            agents: agentsWith(view.agents, "hooks"),
          };
        view.draft = {
          ...draft,
          command: data.uploaded.command,
          skill: data.uploaded.skill,
          agents: draft.agents.length ? draft.agents : agentsWith(view.agents, "hooks"),
        };
      }
      if (reset) {
        view.draft = undefined;
        view.busy = null;
        close();
        return;
      }
    } catch (error) {
      journalCaught(error, "hooks.createHookSettings.hookRequest", null);
      if (started !== generation) return;
      if (error instanceof Error && error.cause === 403 && body === undefined) view.denied = true;
      else view.error = error instanceof Error ? error.message : "Could not change hooks.";
    }
    view.busy = null;
    paint();
  };
  const click = (event: Event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-hook]");
    if (!button || view.busy) return;
    if (button.dataset.hook === "cancel") {
      button.closest("form")?.reset();
      view.draft = undefined;
      view.error = null;
      close();
    }
    if (button.dataset.hook === "reload") void run("Loading hooks…", undefined);
    if (button.dataset.hook === "remove" && confirm("Remove this hook from every new run?"))
      void run("Removing the hook…", { action: "remove", id: button.dataset.id ?? "" });
  };
  const submit = (event: Event) => {
    event.preventDefault();
    if (view.busy) return;
    const form = event.target as HTMLFormElement;
    if (form.id === "hook-upload-form") return;
    const draft = readDraft();
    if (!draft || !draft.command.trim() || draft.agents.length === 0) {
      view.draft = draft;
      view.error = !draft?.command.trim()
        ? "Enter the hook's command."
        : "Choose at least one agent for this hook.";
      paint();
      return;
    }
    void run(
      "Adding the hook…",
      {
        action: "add",
        event: draft.event,
        command: draft.command,
        matcher: draft.matcher,
        timeoutSeconds: draft.timeout,
        skill: draft.skill,
        agents: draft.agents,
      },
      true,
    );
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    if (input.name !== "hook-upload" || !input.files?.length || view.busy || !engine) return;
    const file = input.files[0]!;
    const draft = readDraft();
    const form = new FormData();
    form.append("folder", file.name);
    form.append("path", file.name);
    form.append("file", file);
    for (const agent of draft?.agents?.length ? draft.agents : agentsWith(view.agents, "hooks"))
      form.append("agents", agent);
    input.value = "";
    void run("Uploading hook script…", form, false);
  };
  return {
    mount(next, nextEngine) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("click", click);
      root?.removeEventListener("submit", submit);
      root?.removeEventListener("change", change);
      if (engine !== nextEngine) {
        generation += 1;
        view = { data: null, busy: null, error: null, notice: null };
      }
      root = next;
      engine = nextEngine;
      root.addEventListener("click", click);
      root.addEventListener("submit", submit);
      root.addEventListener("change", change);
      if (!engine) {
        view.error = "Connect to your Paws dashboard to manage hooks.";
        paint();
      } else if (!view.data && !view.busy && !view.denied) void run("Loading hooks…", undefined);
      else {
        paint();
        const started = generation;
        if (view.data)
          void refreshAgents(engine, next, view.agents, (agents, repaint) => {
            if (root !== next || started !== generation) return;
            view.agents = agents;
            if (repaint) paint();
          });
      }
    },
  };
}
