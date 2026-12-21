import { journalCaught } from "../journal";

export type IssueViewMode = "simple" | "detailed";

const STORAGE_KEY = "paws.issueViewMode";

function parseMode(value: string | null | undefined): IssueViewMode {
  return value === "detailed" ? "detailed" : "simple";
}

/** Like Appearance, this is a browser preference, never a workspace setting. */
export function readIssueViewMode(): IssueViewMode {
  try {
    return parseMode(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch (error) {
    journalCaught(error, "issue-view-preference.read", null);
    return "simple";
  }
}

export function writeIssueViewMode(mode: IssueViewMode): boolean {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, mode);
    return true;
  } catch (error) {
    journalCaught(error, "issue-view-preference.write", null);
    return false;
  }
}

export function renderIssueViewPreference(): string {
  const mode = readIssueViewMode();
  return `<section aria-labelledby="issue-display-heading"><h2 id="issue-display-heading" class="ds-settings-section">Display</h2><div class="ds-setting"><div><label for="issue-view-mode">Issue detail view</label><p id="issue-view-mode-hint" class="ds-hint">Simple shows progress and next steps. Detailed adds stage timings and check output. Saved in this browser only.</p></div><div class="ds-controls"><select id="issue-view-mode" aria-describedby="issue-view-mode-hint"><option value="simple"${mode === "simple" ? " selected" : ""}>Simple</option><option value="detailed"${mode === "detailed" ? " selected" : ""}>Detailed</option></select><p id="issue-view-mode-feedback" class="ds-hint empty:hidden" role="status"></p></div></div></section>`;
}

// Shared Settings rendering is also imported by server-side tests, which do not use DOM lib types.
type IssueViewControl = {
  value: string;
  ownerDocument: { getElementById(id: string): { textContent: string | null } | null };
  addEventListener(type: "change", callback: (event: Event) => void): void;
};

function changeIssueViewMode(event: Event): void {
  const select = event.currentTarget as IssueViewControl | null;
  if (!select) return;
  const feedback = select.ownerDocument.getElementById("issue-view-mode-feedback");
  try {
    localStorage.setItem(STORAGE_KEY, parseMode(select.value));
    if (feedback) feedback.textContent = "";
  } catch (error) {
    journalCaught(error, "issue-view-preference.write", null);
    select.value = readIssueViewMode();
    if (feedback) feedback.textContent = "This browser could not save your preference.";
  }
}

export function mountIssueViewPreference(select: IssueViewControl | null): void {
  // addEventListener deduplicates the same callback if the dashboard paints
  // again without replacing this control.
  select?.addEventListener("change", changeIssueViewMode);
}
