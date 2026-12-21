import { journalCaught } from "../journal";
import { esc } from "./format";
import { paintSettingsActions, settingsTable } from "./settings-markup";
import { settingsTime } from "./settings-time";
import { renderMarkup } from "./theme";
import { workspaceReader, workspaceUserId } from "./workspace";

type AuditEntry = {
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

  function paint() {
    if (!root?.isConnected) return;
    paintSettingsActions(
      `<button class="btn" type="button" id="audit-refresh" data-audit="refresh"${loading ? " disabled" : ""}>Refresh history</button>`,
    );
    document
      .querySelector('[data-audit="refresh"]')
      ?.addEventListener("click", () => void load(false));
    renderMarkup(
      root,
      `<div class="settings-records"><p class="ds-hint empty:hidden" role="status">${esc(message)}</p>${entries ? `<div data-audit-table>${auditTableMarkup(entries)}</div>` : ""}${nextBefore === null ? "" : `<div><button class="btn" type="button" id="audit-older" data-audit="older"${loading ? " disabled" : ""}>Load older changes</button></div>`}</div>`,
    );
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
