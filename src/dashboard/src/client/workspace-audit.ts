import {
  contextFacts,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { journalCaught } from "../journal";
import { esc } from "./format";
import { paintSettingsActions, settingsTable } from "./settings-markup";
import { settingsTime } from "./settings-time";
import { renderMarkup } from "./theme";
import { workspaceReader, workspaceUserId } from "./workspace";

export type AuditEntry = {
  id: number;
  actorId: string | null;
  actorName: string | null;
  action: string;
  subject: string;
  createdAt: number;
};

const COLUMNS = ["Change", "Person", "Time", "Details"].map((label) => ({ label }));

function auditTableMarkup(entries: readonly AuditEntry[]): string {
  return settingsTable({
    label: "Workspace audit changes",
    columns: COLUMNS,
    rows: entries.map((entry) => ({
      cells: [
        esc(entry.action.replaceAll(/[._]/g, " ")),
        esc(entry.actorName ?? entry.actorId ?? "Paws"),
        settingsTime(entry.createdAt),
        esc(entry.subject),
      ],
    })),
    empty: "No workspace changes recorded yet.",
  });
}

export function createAuditSettings() {
  let root: HTMLElement | null = null;
  let reader = "";
  let entries: AuditEntry[] | null = null;
  let nextBefore: number | null = null;
  let message = "";
  let loading = false;

  let query = "";
  let action = "";
  function filtered() {
    const term = query.trim().toLowerCase();
    return (entries ?? []).filter(
      (entry) =>
        (!action || action === entry.action) &&
        (!term ||
          [
            entry.actorName ?? entry.actorId ?? "Paws",
            entry.action.replaceAll(/[._]/g, " "),
            entry.subject,
          ].some((value) => value.toLowerCase().includes(term))),
    );
  }
  function paintTable() {
    if (!root) return;
    const rows = filtered();
    const target = root.querySelector("[data-audit-table]");
    if (target)
      renderMarkup(
        target,
        rows.length || !entries?.length
          ? auditTableMarkup(rows)
          : '<p class="settings-empty">No matching changes.</p>',
      );
    workspaceContext(
      root,
      entries
        ? contextSection(
            "Activity",
            contextTotal(rows.length, "of " + entries.length + " changes") +
              contextFacts([
                ["People", new Set(rows.map((entry) => entry.actorId).filter(Boolean)).size],
                ["Change types", new Set(rows.map((entry) => entry.action)).size],
              ]) +
              contextLink("Workspace members", { view: "workspace", page: "members" }),
          )
        : "",
    );
    const button = document.querySelector<HTMLButtonElement>("#audit-export");
    if (button) button.disabled = loading || !rows.length;
  }
  function download() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(filtered(), null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "workspace-audit.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function paint() {
    if (!root?.isConnected) return;
    paintSettingsActions(
      `<button class="btn" type="button" id="audit-refresh" data-audit="refresh"${loading ? " disabled" : ""}>Refresh history</button><button class="btn" type="button" id="audit-export">Download</button>`,
    );
    document
      .querySelector('[data-audit="refresh"]')
      ?.addEventListener("click", () => void load(false));
    document.querySelector("#audit-export")?.addEventListener("click", download);
    const options = [...new Set((entries ?? []).map((entry) => entry.action))].sort();
    if (!options.includes(action)) action = "";
    const controls = `<div class="settings-records-bar"><input type="search" class="ws-filter" id="audit-query" aria-label="Search changes" placeholder="Search changes" value="${esc(query)}"><select class="ws-filter" id="audit-action" aria-label="Change type"><option value="">All changes</option>${options.map((value) => `<option value="${esc(value)}"${action === value ? " selected" : ""}>${esc(value.replaceAll(/[._]/g, " "))}</option>`).join("")}</select></div>`;
    renderMarkup(
      root,
      `<div class="settings-records">${entries ? `${controls}<div data-audit-table></div>` : ""}${nextBefore === null ? "" : `<div><button class="btn" type="button" id="audit-older" data-audit="older"${loading ? " disabled" : ""}>Load older changes</button></div>`}<p class="ds-hint" role="status">${esc(message)}</p></div>`,
    );
    const input = root.querySelector<HTMLInputElement>("#audit-query");
    if (input)
      input.oninput = () => {
        query = input.value;
        paintTable();
      };
    const choice = root.querySelector<HTMLSelectElement>("#audit-action");
    if (choice)
      choice.onchange = () => {
        action = choice.value;
        paintTable();
      };
    paintTable();
    root.querySelector('[data-audit="older"]')?.addEventListener("click", () => void load(true));
  }

  async function load(append: boolean) {
    if (loading) return;
    const asked = reader;
    loading = true;
    message = entries ? "" : "Loading audit history…";
    paint();
    try {
      const response = await fetch(
        `/api/workspaces/audit${append ? `?before=${nextBefore}` : ""}`,
        { cache: "no-store" },
      );
      if (asked !== reader) return;
      if (response.status === 401 || response.status === 403) {
        entries = null;
        nextBefore = null;
        throw new Error("Workspace administration is required. Sign in again to check access.");
      }
      if (!response.ok) throw new Error("Audit history could not be loaded. Refresh to try again.");
      const page = (await response.json()) as { entries: AuditEntry[]; nextBefore: number | null };
      entries = append ? [...(entries ?? []), ...page.entries] : page.entries;
      nextBefore = page.nextBefore;
      message = "";
    } catch (error) {
      journalCaught(error, "workspace-audit.load.fetch", null);
      message = error instanceof Error ? error.message : "Audit history is unavailable.";
    } finally {
      loading = false;
      paint();
      if (asked !== reader) void load(false);
    }
  }

  return {
    mount(next: HTMLElement) {
      const nextReader = workspaceReader();
      if (nextReader !== reader) {
        reader = nextReader;
        action = "";
        query = "";
        entries = null;
        nextBefore = null;
        message = "";
      } else if (next === root) return;
      root = next;
      if (workspaceUserId() === null) {
        renderMarkup(
          root,
          '<p class="settings-empty">Configure workspace sign-in to view workspace changes.</p>',
        );
        return;
      }
      paint();
      if (!entries) void load(false);
    },
  };
}
