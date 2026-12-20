import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { setExperimentShown, settingsAreEditable } from "./settings-pages";
import { renderMarkup } from "./theme";

type Flags = {
  planningSessions: boolean;
  prLabelTool: boolean;
  linkedPullRequests: boolean;
  pullRequestArtifacts: boolean;
  itemSpendBudget?: boolean;
  agentTurnLimit?: boolean;
  pluginSystem?: boolean;
  moveStoredSessions: boolean;
  mcpServers?: boolean;
  slackAgent?: boolean;
};
type IssueVm = Record<string, unknown> & { exeDevImage?: boolean; exeDevStandalone?: boolean };
type Note = { text: string; failed: boolean };
type Switch = {
  id: string;
  label: string;
  hint: string;
  on: boolean;
  save: (on: boolean) => Promise<string>;
};

const EXE_DEV = '<a href="http://exe.dev">exe.dev</a>';

async function request<T>(engine: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(new URL(path, engine), {
    method: body === undefined ? "GET" : "PUT",
    cache: "no-store",
    headers: {
      Accept: "application/json",
      ...(body === undefined
        ? {}
        : { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch((error: unknown) => {
    journalCaught(error, "experimental-settings.request.json", null);
    return {};
  });
  if (!response.ok)
    throw new Error(
      typeof data.error === "string" ? data.error : `Request failed (${response.status}).`,
    );
  return data as T;
}

export function createExperimentalSettings() {
  let root: HTMLElement | null = null;
  let engine: string | null = null;
  let flags: Flags | null = null;
  let issueVm: IssueVm | null = null;
  let exeDevOn = false;
  let busy = false;
  let note: Note | null = null;
  const fail = (error: unknown, key: string) => {
    journalCaught(error, `experimental-settings.${key}`, null);
    note = { text: error instanceof Error ? error.message : "Try again.", failed: true };
  };
  const flag =
    (key: Exclude<keyof Flags, "planningSessions">, label: string) => async (on: boolean) => {
      flags = {
        ...flags!,
        ...(await request<Flags>(engine!, "/api/settings/experimental", { [key]: on })),
      };
      return `${label} setting saved.`;
    };
  const vmSwitch =
    (key: "exeDevImage" | "exeDevStandalone", done: string) => async (on: boolean) => {
      issueVm = await request<IssueVm>(engine!, "/api/settings/issue-vm", {
        ...issueVm,
        [key]: on,
      });
      return done;
    };
  const switches = (): Switch[] => [
    ...(flags
      ? [
          {
            id: "planning-sessions",
            label: "Planning sessions",
            hint: "Delegate an idea or a rough request to Paws, for example from Workbench, and it starts a planning session.",
            on: flags.planningSessions,
            save: async (on: boolean) => {
              const saved = await request<{ enabled: boolean }>(engine!, "/api/settings/planning", {
                enabled: on,
              });
              flags = { ...flags!, planningSessions: saved.enabled };
              return "Planning sessions setting saved.";
            },
          },
          {
            id: "pr-label-tool",
            label: "Pull request label tool",
            hint: "The agent can add and remove labels on its pull request at any time, not only when it opens it. Agents get it with the runner release that ships it.",
            on: flags.prLabelTool,
            save: flag("prLabelTool", "Pull request label tool"),
          },
          {
            id: "linked-pull-requests",
            label: "Continue linked pull requests",
            hint: "When the Linear issue links an open pull request in the same repository, Paws works on that pull request instead of opening a new one.",
            on: flags.linkedPullRequests,
            save: flag("linkedPullRequests", "Continue linked pull requests"),
          },
          {
            id: "pull-request-artifacts",
            label: "Pull request artifacts",
            hint: "Paws publishes its Closeout report, checks and evidence as an artifact on the pull request's Artifacts tab, and the description keeps a one-line result with a link. GitHub's artifacts are in public preview.",
            on: flags.pullRequestArtifacts === true,
            save: flag("pullRequestArtifacts", "Pull request artifacts"),
          },
          {
            id: "item-spend-budget",
            label: "Item spend budget",
            hint: "Stops an item at the dollar budget set by <code>limits.item_spend_usd</code> in paws.yaml and asks in Linear whether to keep going or stop. With this off, the budget is never enforced.",
            on: flags.itemSpendBudget === true,
            save: flag("itemSpendBudget", "Item spend budget"),
          },
          {
            id: "agent-turn-limit",
            label: "Agent turn limit",
            hint: "Asks before an item passes the turn count set by <code>limits.item_turns</code> in paws.yaml. With this off, the limit is never enforced.",
            on: flags.agentTurnLimit === true,
            save: flag("agentTurnLimit", "Agent turn limit"),
          },
          {
            id: "plugin-system",
            label: "Plugin system",
            hint: "Off by default. Enables the built-in plugin registry after restarting Paws. Existing workflows stay unchanged. Turning it off hides the plugin inventory.",
            on: flags.pluginSystem === true,
            save: flag("pluginSystem", "Plugin system"),
          },
          {
            id: "move-stored-sessions",
            label: "Move waiting work to a free runner",
            hint: "When an item's runner is busy and its agent session is saved, move it to a free runner at once and restore the session there. The session shows whether the restore worked.",
            on: flags.moveStoredSessions,
            save: flag("moveStoredSessions", "Move waiting work to a free runner"),
          },
          {
            id: "mcp-servers",
            label: "MCP servers",
            hint: "Admins connect MCP servers such as Datadog or Sentry in Settings › Workspace › MCP servers, and agents get the read-only tools they allow.",
            on: flags.mcpServers === true,
            save: async (on: boolean) => {
              const done = await flag("mcpServers", "MCP servers")(on);
              setExperimentShown("mcpServers", flags!.mcpServers === true);
              return done;
            },
          },
          {
            id: "slack-agent",
            label: "Slack agent and connections",
            hint: "Admins can set up the Slack agent and its connections. Slack replies stay on your runners until a workspace verifies and selects its API agent, and no connection is turned on for you. Turning this off stops unfinished Slack agent work and keeps its settings.",
            on: flags.slackAgent === true,
            save: async (on: boolean) => {
              const done = await flag("slackAgent", "Slack agent and connections")(on);
              setExperimentShown("slackAgent", flags!.slackAgent === true);
              return done;
            },
          },
        ]
      : []),
    ...(issueVm
      ? [
          {
            id: "runner-image",
            label: "Runner image",
            hint: `Start ${EXE_DEV} VMs from the Paws runner image. Faster starts: the runner, Docker and Tailscale come preinstalled. When no image exists for the runner version, Paws installs as before.`,
            on: issueVm.exeDevImage === true,
            save: vmSwitch("exeDevImage", "Runner image setting saved."),
          },
          ...(exeDevOn
            ? [
                {
                  id: "standalone-vms",
                  label: "Standalone VMs",
                  hint: `Give each issue VM its own reserved capacity on ${EXE_DEV} instead of sharing your team's pool. Needs a plan with standalone VMs.`,
                  on: issueVm.exeDevStandalone === true,
                  save: vmSwitch("exeDevStandalone", "Standalone VMs setting saved."),
                },
              ]
            : []),
        ]
      : []),
  ];
  const paint = () => {
    if (!root) return;
    const admin = settingsAreEditable();
    const off = !admin || busy ? " disabled" : "";
    const rows = switches()
      .map(
        ({ id, label, hint, on }) =>
          `<div class="opts"><div data-design-primitive><label class="ds-choice"><input id="experimental-${id}" type="checkbox" role="switch" aria-describedby="experimental-${id}-hint"${on ? " checked" : ""}${off}><span class="ds-choice-mark ds-choice-toggle" aria-hidden="true"></span><span class="min-w-0">${label}</span></label></div><p class="sub" id="experimental-${id}-hint">${hint}</p></div>`,
      )
      .join("");
    const member = admin
      ? ""
      : '<p class="sub" id="experimental-admin">Only a workspace admin can change this.</p>';
    const message = note
      ? `<p class="settings-message${note.failed ? " err" : ""}" role="${note.failed ? "alert" : "status"}">${esc(note.text)}</p>`
      : "";
    renderMarkup(root, `<section class="col">${rows}${rows ? member : ""}${message}</section>`);
  };
  const load = async () => {
    const admin = settingsAreEditable();
    await Promise.all([
      request<Flags>(engine!, "/api/settings/experimental")
        .then((data) => {
          flags = data;
          setExperimentShown("mcpServers", data.mcpServers === true);
          setExperimentShown("slackAgent", data.slackAgent === true);
        })
        .catch((error: unknown) => fail(error, "flags")),
      request<{ offProviders?: string[] }>(engine!, "/api/settings/vm-sizes")
        .then((data) => (exeDevOn = !data.offProviders?.includes("exe-dev")))
        .catch((error: unknown) => journalCaught(error, "experimental-settings.vm", null)),
      admin
        ? request<IssueVm>(engine!, "/api/settings/issue-vm")
            .then((data) => (issueVm = data))
            .catch((error: unknown) => fail(error, "issue-vm"))
        : null,
    ]);
    paint();
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const entry = switches().find(({ id }) => input.id === `experimental-${id}`);
    if (!entry || !engine || busy || !settingsAreEditable()) return;
    busy = true;
    note = { text: "Saving…", failed: false };
    paint();
    void entry
      .save(input.checked)
      .then((text) => (note = { text, failed: false }))
      .catch((error: unknown) => fail(error, entry.id))
      .finally(() => {
        busy = false;
        paint();
      });
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("change", change);
      root = next;
      engine = nextEngine;
      flags = null;
      issueVm = null;
      exeDevOn = false;
      note = null;
      root.addEventListener("change", change);
      paint();
      if (engine) void load();
    },
  };
}
