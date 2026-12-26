import { contextMeter, contextSection, contextTotal, workspaceContext } from "./workspace-context";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsAreEditable } from "./settings-pages";
import { paintSettingsActions, settingsStatus, settingsTag } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsChoice, settingsRow, settingsSection } from "./ui/design-markup";

type Flags = {
  prLabelTool: boolean;
  linkedPullRequests: boolean;
  pullRequestArtifacts: boolean;
  pluginSystem?: boolean;
};
type Switch = {
  id: string;
  key: keyof Flags;
  label: string;
  hint: string;
  choice: string;
  saved: string;
};
type Note = { text: string; id?: string; state?: "ok" | "bad" };

const GROUPS: readonly (readonly [string, readonly Switch[]])[] = [
  [
    "Pull requests",
    [
      {
        id: "experimental-pr-label-tool",
        key: "prLabelTool",
        label: "Pull request label tool",
        hint: "The agent can change labels at any time, not only when it opens the pull request. Agents get it with the runner release that ships it.",
        choice: "Let agents add and remove labels",
        saved: "Saved",
      },
      {
        id: "experimental-linked-pull-requests",
        key: "linkedPullRequests",
        label: "Continue linked pull requests",
        hint: "When a Linear issue links an open pull request in the same repository, Paws does not open a new one.",
        choice: "Keep working on the linked pull request",
        saved: "Saved",
      },
      {
        id: "experimental-pull-request-artifacts",
        key: "pullRequestArtifacts",
        label: "Pull request artifacts",
        hint: "Puts the Closeout report, checks and evidence on the pull request's Artifacts tab. The description keeps a one-line result with a link. GitHub's artifacts are in public preview.",
        choice: "Publish the Closeout report as an artifact",
        saved: "Saved",
      },
    ],
  ],
  [
    "Plugins",
    [
      {
        id: "experimental-plugin-system",
        key: "pluginSystem",
        label: "Plugin system",
        hint: "Applies after Paws restarts. Built-in VM providers stay available and keep cleaning up existing VMs when this is off.",
        choice: "Load experimental plugins",
        saved: "Saved. Restart Paws to apply it.",
      },
    ],
  ],
];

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
  let busy = false;
  let note: Note | null = null;
  const fail = (error: unknown, key: string, id?: string) => {
    journalCaught(error, `experimental-settings.${key}`, null);
    note = { id, text: error instanceof Error ? error.message : "Try again.", state: "bad" };
  };
  const noteMarkup = ({ text, state }: Note) =>
    state
      ? `<div role="${state === "bad" ? "alert" : "status"}">${settingsStatus(state, text)}</div>`
      : `<p class="settings-empty" role="status">${esc(text)}</p>`;
  const row = ({ id, key, label, hint, choice }: Switch, values: Flags) =>
    settingsRow(
      { label, hint, controlId: id },
      `${settingsChoice({
        kind: "toggle",
        id,
        label: choice,
        defaultChecked: values[key] === true,
        disabled: !settingsAreEditable() || busy,
        "aria-describedby": `${id}-hint`,
      })}${note?.id === id ? noteMarkup(note) : ""}`,
    );
  const paint = () => {
    if (!root) return;
    paintSettingsActions(settingsAreEditable() ? "" : settingsTag("View only"));
    const values = flags;
    const allSwitches = GROUPS.flatMap(([, features]) => features);
    const enabled = allSwitches.filter((feature) => values?.[feature.key] === true);
    workspaceContext(
      root,
      values
        ? contextSection(
            "Enabled features",
            contextTotal(enabled.length, "of " + allSwitches.length) +
              contextMeter("Enabled features", enabled.length, allSwitches.length) +
              "<p>Changes save automatically. Restart Paws after changing the plugin system.</p>",
          )
        : "",
    );
    if (values === null) {
      renderMarkup(
        root,
        note?.state === "bad"
          ? `${noteMarkup(note)}<button class="btn compact self-start" type="button" data-experimental-reload>Try again</button>`
          : noteMarkup({ text: "Loading experimental settings…" }),
      );
      return;
    }
    renderMarkup(
      root,
      `<div>${GROUPS.map(
        ([title, switches]) =>
          `${settingsSection(title)}${switches.map((entry) => row(entry, values)).join("")}`,
      ).join(
        "",
      )}</div>${settingsAreEditable() ? "" : '<p class="settings-empty" id="experimental-admin">Only a workspace admin can change this.</p>'}`,
    );
    if (!busy)
      for (const entry of GROUPS.flatMap(([, switches]) => switches)) {
        const input = root.querySelector<HTMLInputElement>(`#${entry.id}`);
        if (input) input.checked = values[entry.key] === true;
      }
  };
  const load = async () => {
    const target = engine!;
    note = null;
    paint();
    await request<Flags>(target, "/api/settings/experimental")
      .then((data) => {
        flags = data;
      })
      .catch((error: unknown) => fail(error, "flags"));
    paint();
  };
  const change = (event: Event) => {
    const input = event.target as HTMLInputElement;
    const entry = GROUPS.flatMap(([, switches]) => switches).find(({ id }) => id === input.id);
    if (!entry || !engine || busy || !settingsAreEditable()) return;
    const { id, key, saved } = entry;
    busy = true;
    note = { id, text: "Saving…" };
    paint();
    void request<Flags>(engine, "/api/settings/experimental", { [key]: input.checked })
      .then((next) => {
        flags = { ...flags!, ...next };
        note = { id, text: saved, state: "ok" };
      })
      .catch((error: unknown) => fail(error, id.replace("experimental-", ""), id))
      .finally(() => {
        busy = false;
        paint();
        if (document.activeElement === document.body)
          root?.querySelector<HTMLElement>(`#${id}`)?.focus();
      });
  };
  const click = (event: Event) => {
    if ((event.target as Element).closest("[data-experimental-reload]")) void load();
  };
  return {
    mount(next: HTMLElement, nextEngine: string | null) {
      if (root === next && engine === nextEngine) return;
      root?.removeEventListener("change", change);
      root?.removeEventListener("click", click);
      root = next;
      engine = nextEngine;
      flags = null;
      note = null;
      root.addEventListener("change", change);
      root.addEventListener("click", click);
      if (engine) void load();
      else paint();
    },
  };
}
