import {
  freezeBulkArchive,
  retryBulkArchive,
  runBulkArchive,
  type BulkArchiveOutcome,
  type BulkArchiveReply,
  type BulkArchiveTarget,
} from "../bulk-archive";
import { WORK_ARCHIVE_PATH } from "../contract";
import { journalCaught } from "../journal";
import { readCsrfToken } from "./csrf";

type Row = { id: string; version?: number; archivable?: boolean; archivedAt?: string };

function rowTask(row: HTMLElement): Row {
  const version = Number(row.dataset.issueVersion ?? "");
  return {
    id: row.dataset.issueId ?? "",
    ...(row.dataset.issueVersion && Number.isInteger(version) ? { version } : {}),
    ...(row.dataset.issueArchivable === "true" ? { archivable: true } : {}),
    ...(row.dataset.issueArchived === "true" ? { archivedAt: "" } : {}),
  };
}

const plural = (count: number) => `${count} task${count === 1 ? "" : "s"}`;

export function bulkArchiveSummary(outcome: BulkArchiveOutcome): string {
  const past = outcome.archived ? "archived" : "restored";
  const total = outcome.succeeded.length + outcome.stale.length + outcome.failed.length;
  return [
    `${outcome.archived ? "Archived" : "Restored"} ${outcome.succeeded.length} of ${plural(total)}.`,
    outcome.stale.length ? `${plural(outcome.stale.length)} changed since you looked.` : "",
    outcome.failed.length ? `${plural(outcome.failed.length)} could not be ${past}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

async function send(body: BulkArchiveTarget & { archived: boolean }): Promise<BulkArchiveReply> {
  const response = await fetch(WORK_ARCHIVE_PATH, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-paws-csrf": readCsrfToken(document) },
    body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as { stale?: unknown } | null;
  return { status: response.status, ...(json?.stale === true ? { stale: true } : {}) };
}

export function createBulkArchive(options: {
  selected: Set<string>;
  /** Reloads the list and resolves true only when fresh rows were painted. */
  reload: () => Promise<boolean>;
  confirm?: (message: string) => boolean;
}) {
  const ask = options.confirm ?? ((message: string) => window.confirm(message));
  let outcome: BulkArchiveOutcome | null = null;
  let note = "";
  let busy = false;

  const shownRows = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLElement>(".issue-row")].filter((row) => !row.hidden).map(rowTask);
  const shownTargets = (root: ParentNode, archived: boolean) =>
    freezeBulkArchive(shownRows(root), options.selected, archived);

  function sync(root: ParentNode | null): void {
    if (!root) return;
    for (const button of root.querySelectorAll<HTMLButtonElement>("button[data-issue-bulk]")) {
      const archived = button.dataset.issueBulk === "archive";
      const count = shownTargets(root, archived).length;
      button.hidden = count === 0;
      button.disabled = busy;
      button.textContent = `${archived ? "Archive" : "Restore"} selected (${count})`;
    }
    const result = root.querySelector<HTMLElement>("[data-issue-bulk-result]");
    if (!result) return;
    const text = [outcome ? bulkArchiveSummary(outcome) : "", note].filter(Boolean).join(" ");
    result.hidden = text === "";
    const bar = root.querySelector<HTMLElement>("[data-issue-bulk-bar]");
    if (bar)
      bar.hidden = result.hidden && !bar.querySelector("button[data-issue-bulk]:not([hidden])");
    const message = result.querySelector<HTMLElement>("[data-issue-bulk-text]");
    if (message) message.textContent = text;
    const retryButton = result.querySelector<HTMLButtonElement>('[data-action="issue-bulk-retry"]');
    if (retryButton) {
      retryButton.hidden = !outcome || outcome.stale.length + outcome.failed.length === 0;
      retryButton.disabled = busy;
    }
  }

  async function run(targets: BulkArchiveTarget[], archived: boolean): Promise<void> {
    busy = true;
    sync(document.querySelector(".issue-list"));
    try {
      outcome = await runBulkArchive(targets, archived, send);
      note = "";
      for (const id of outcome.succeeded) options.selected.delete(id);
      await options.reload();
    } catch (caught) {
      journalCaught(caught, "bulkArchive.run", null);
    } finally {
      busy = false;
      sync(document.querySelector(".issue-list"));
    }
  }

  async function start(root: ParentNode, archived: boolean): Promise<void> {
    if (busy) return;
    const targets = shownTargets(root, archived);
    if (!targets.length) return;
    const verb = archived ? "Archive" : "Restore";
    if (!ask(`${verb} ${plural(targets.length)}? Only the tasks you selected change.`)) return;
    await run(targets, archived);
  }

  async function retry(): Promise<void> {
    if (busy || !outcome) return;
    const last = outcome;
    note = "";
    busy = true;
    sync(document.querySelector(".issue-list"));
    let fresh = false;
    try {
      fresh = await options.reload();
    } catch (caught) {
      journalCaught(caught, "bulkArchive.retry", null);
    } finally {
      busy = false;
    }
    if (!fresh) {
      note = "The list could not be refreshed. Try again in a moment.";
      sync(document.querySelector(".issue-list"));
      return;
    }
    const targets = retryBulkArchive(last, shownRows(document));
    if (!targets.length) {
      outcome = null;
      note =
        "Nothing left to retry. The remaining tasks changed, are hidden or are no longer available.";
      sync(document.querySelector(".issue-list"));
      return;
    }
    const verb = last.archived ? "archiving" : "restoring";
    if (!ask(`Retry ${verb} ${plural(targets.length)} at their current versions?`)) {
      sync(document.querySelector(".issue-list"));
      return;
    }
    await run(targets, last.archived);
  }

  return { sync, start, retry };
}
