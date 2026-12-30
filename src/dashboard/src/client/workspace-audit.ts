import {
  contextFacts,
  contextLink,
  contextSection,
  contextTotal,
  workspaceContext,
} from "./workspace-context";
import { journalCaught } from "../journal";
import { Download, RefreshCw } from "lucide-react";
import { actionStyle, icon } from "./work-pages";
import { ago, esc } from "./format";
import { settingsFold } from "./ui/design-markup";
import { plainMarkup } from "./settings-forms";
import { settingsDate } from "./settings-time";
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

function auditRows(entries: readonly AuditEntry[]): string {
  const now = new Date();
  return (
    entries
      .map((entry) => {
        const at = new Date(entry.createdAt);
        const time = settingsDate(at);
        return settingsFold(
          {
            id: "audit-change-" + entry.id,
            label: entry.action.replaceAll(/[._]/g, " "),
            value:
              now.getTime() - entry.createdAt < 86_400_000
                ? ago(at.toISOString(), now.toISOString())
                : time,
          },
          plainMarkup(
            contextFacts([
              ["Changed by", entry.actorName ?? entry.actorId ?? "Paws"],
              ["Details", entry.subject],
              ["Time", time],
            ]),
          ),
        );
      })
      .join("") || '<p class="settings-empty">No workspace changes recorded yet.</p>'
  );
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
  function paintRows() {
    if (!root) return;
    const rows = filtered();
    const target = root.querySelector<HTMLElement>("[data-audit-table]");
    if (target && entries) {
      target.dataset.workspaceStatus =
        entries.length +
        (entries.length === 1 ? " change" : " changes") +
        (nextBefore === null ? " recorded" : " loaded");
      renderMarkup(
        target,
        rows.length || !entries?.length
          ? auditRows(rows)
          : '<p class="settings-empty">No matching changes.</p>',
      );
    }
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
    const button = root.querySelector<HTMLButtonElement>("#audit-export");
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
    const refresh = `<button ${actionStyle("ghost")} type="button" id="audit-refresh" data-audit="refresh" aria-label="Refresh history" title="Refresh history"${loading ? " disabled" : ""}>${icon(RefreshCw)}</button>`;
    const downloadButton = `<button ${actionStyle("ghost")} type="button" id="audit-export" aria-label="Download" title="Download filtered changes">${icon(Download)}</button>`;
    const options = [...new Set((entries ?? []).map((entry) => entry.action))].sort();
    if (!options.includes(action)) action = "";
    const controls = plainMarkup(
      `<div class="ws-record-tools"><h2>Recent changes</h2><input type="search" class="ws-filter" id="audit-query" aria-label="Search changes" placeholder="Filter changes…" value="${esc(query)}"><select class="ws-filter" id="audit-action" aria-label="Change type"><option value="">All changes</option>${options.map((value) => `<option value="${esc(value)}"${action === value ? " selected" : ""}>${esc(value.replaceAll(/[._]/g, " "))}</option>`).join("")}</select>${refresh}${downloadButton}</div>`,
    );
    renderMarkup(
      root,
      `<div class="settings-records">${controls}${entries ? '<div data-audit-table data-workspace-tone="mute"></div>' : ""}${nextBefore === null ? "" : `<div><button class="btn" type="button" id="audit-older" data-audit="older"${loading ? " disabled" : ""}>Load older changes</button></div>`}<p class="ds-hint" role="status">${esc(message)}</p></div>`,
    );
    root.querySelector('[data-audit="refresh"]')?.addEventListener("click", () => void load(false));
    root.querySelector("#audit-export")?.addEventListener("click", download);
    const input = root.querySelector<HTMLInputElement>("#audit-query");
    if (input)
      input.oninput = () => {
        query = input.value;
        paintRows();
      };
    const choice = root.querySelector<HTMLSelectElement>("#audit-action");
    if (choice)
      choice.onchange = () => {
        action = choice.value;
        paintRows();
      };
    paintRows();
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
