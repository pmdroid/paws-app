import type { InstalledAgent } from "../agents";
import { journalCaught } from "../journal";
import { addAgentNotice, installedName, loadAgents } from "./agents";
import { readCsrfToken } from "./csrf";
import { esc } from "./format";
import { settingsStatus, settingsTable } from "./settings-markup";
import { settingsAreEditable } from "./settings-pages";
import { paintSaveBar } from "./settings-save-bar";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";
import { workspaceReader } from "./workspace-identity";

const choices = {
  "": "Not required",
  subscription: "Subscription",
  api_key: "API key",
  either: "Subscription or API key",
};
const effects = [
  ["Not required", "no rule. A member's work runs on any login they have."],
  ["Subscription", "a member's work runs only on their plan login."],
  ["API key", "a member's work runs only on their API key."],
  ["Subscription or API key", "either one works."],
] as const;
const explained = `<p class="ds-hint">Choose which login each member needs for an agent. Paws asks members without it to sign in. Nothing is required until you save a choice, and work that already started isn't affected.</p>
<ul class="ds-hint">${effects.map(([choice, effect]) => `<li><b>${choice}</b>: ${effect}</li>`).join("")}</ul>
<p class="ds-hint">These rules don't count for work that the workspace pays for.</p>`;
const labels = { ready: "Ready", wrong_type: "Wrong type", expired: "Expired", missing: "Missing" };
type Agents = readonly InstalledAgent[] | null;
type Requirements = Record<string, keyof typeof choices>;
type View = {
  requirements: Requirements;
  suggested: string[];
  members: { name: string; states: Record<string, keyof typeof labels> }[];
};

function readiness(view: View, agents: Agents, page: number) {
  const saved = Object.keys(view.requirements);
  const columns = saved.length ? saved : view.suggested;
  const offset = page * 50;
  const table = settingsTable({
    label: "Member readiness",
    columns: ["Member", ...columns.map((agent) => installedName(agents, agent))].map((label) => ({
      label,
    })),
    empty: "No active members.",
    rows: view.members.slice(offset, offset + 50).map((member) => ({
      cells: [
        esc(member.name),
        ...columns.map((agent) => {
          const state = member.states[agent] ?? "missing";
          return settingsStatus(
            state === "ready" ? "ok" : state === "expired" ? "bad" : "attention",
            labels[state],
          );
        }),
      ],
    })),
  });
  const count = view.members.length;
  return (
    settingsSection("Member readiness") +
    `<p class="ds-hint">${saved.length ? "Based on saved requirements." : "Nothing is required yet. This table shows who is signed in to the agents that your work can use."}</p>` +
    table +
    (count <= 50
      ? ""
      : `<div class="settings-buttons"><button class="btn compact" type="button" data-delta="-1" ${page ? "" : "disabled"}>Previous</button><span role="status">${offset + 1}–${Math.min(count, offset + 50)} of ${count}</span><button class="btn compact" type="button" data-delta="1" ${offset + 50 >= count ? "disabled" : ""}>Next</button></div>`)
  );
}

const prefix = "required-accounts";
export function createRequiredAccounts() {
  let mounted: HTMLElement | undefined;
  let reader = "";
  return {
    mount(root: HTMLElement, engine: string | null) {
      if (!engine || !settingsAreEditable()) return;
      const who = workspaceReader();
      if (root === mounted && who === reader) return;
      mounted = root;
      reader = who;
      const active = () =>
        root === mounted && root.isConnected && who === workspaceReader() && settingsAreEditable();
      const path = new URL("/api/settings/required-accounts", engine);
      let page = 0;
      let busy = false;
      let known: Agents = null;
      async function load(requirements?: Requirements) {
        if (!active() || busy) return;
        busy = true;
        const selectors = Array.from(root.querySelectorAll("select"));
        for (const field of selectors) field.disabled = true;
        if (requirements) paintSaveBar(prefix, { busy: "Saving…" });
        try {
          const listed = loadAgents(engine!);
          const response = await fetch(path, {
            cache: "no-store",
            method: requirements ? "PUT" : "GET",
            headers: requirements
              ? { "content-type": "application/json", "x-paws-csrf": readCsrfToken(document) }
              : {},
            body: requirements ? JSON.stringify({ requirements }) : undefined,
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Could not load account requirements.");
          known = (await listed)?.agents ?? known;
          if (active()) {
            paintSaveBar(prefix, null);
            paint(data, known, !!requirements);
          }
        } catch (error) {
          journalCaught(error, "required-accounts.load", null);
          if (!active()) return;
          const message = error instanceof Error ? error.message : "Try again.";
          if (requirements) paintSaveBar(prefix, { busy: null, error: message });
          else renderMarkup(root, `<p role="alert">${esc(message)}</p>`);
        } finally {
          busy = false;
          for (const field of selectors) field.disabled = false;
        }
      }
      function paint(view: View, agents: Agents, saved: boolean) {
        const offered = (agents ?? []).filter((agent) => agent.supports.accountRules);
        // Invariant: A saved requirement keeps its row when its agent was removed, so saving never drops it.
        const ids = new Set([...offered.map(({ id }) => id), ...Object.keys(view.requirements)]);
        const note = !agents
          ? '<p role="alert">The installed agents could not be loaded. Reload to require another account.</p>'
          : !agents.length
            ? addAgentNotice(true)
            : ids.size
              ? ""
              : '<p class="settings-empty">No installed agent can be required.</p>';
        const rows = [...ids].map((agent) => {
          const id = "require-" + agent;
          const options = Object.entries(choices)
            .map(
              ([value, text]) =>
                `<option value="${value}"${view.requirements[agent] === value ? " selected" : ""}>${text}</option>`,
            )
            .join("");
          return settingsRow(
            {
              label: installedName(agents, agent),
              controlId: id,
            },
            `<select id="${esc(id)}" name="${esc(agent)}">${options}</select>`,
          );
        });
        page = Math.max(0, Math.min(page, Math.ceil(view.members.length / 50) - 1));
        renderMarkup(
          root,
          `<form id="${prefix}-settings-form">${settingsSection("Sign-in requirements")}${ids.size ? explained : ""}${note}${rows.join("")}</form>${saved ? '<p role="status">Requirements saved.</p>' : ""}<div data-readiness>${agents?.length === 0 && !ids.size ? "" : readiness(view, agents, page)}</div>`,
          { preserveEdits: false },
        );
        if (root.closest(".ws-layout"))
          paintSaveBar(prefix, { busy: null, saved: saved ? "Requirements saved." : null });
        const form = root.querySelector("form")!;
        form.onchange = () => paintSaveBar(prefix, { busy: null });
        form.onsubmit = (e) => {
          e.preventDefault();
          const entries = Array.from(form.querySelectorAll("select"))
            .filter((s) => s.value)
            .map((s) => [s.name, s.value]);
          void load(Object.fromEntries(entries));
        };
        form.onreset = () =>
          paintSaveBar(prefix, root.closest(".ws-layout") ? { busy: null } : null);
        const table = root.querySelector<HTMLElement>("[data-readiness]")!;
        table.onclick = (e) => {
          const delta = (e.target as HTMLElement).closest("button")?.dataset.delta;
          if (!delta) return;
          page += Number(delta);
          renderMarkup(table, readiness(view, agents, page));
        };
      }
      renderMarkup(
        root,
        '<p class="settings-empty" role="status">Loading account requirements…</p>',
      );
      void load();
    },
  };
}
