import { createElement } from "react";
import { AppearanceChoices } from "./appearance";
import { standaloneWorkspace } from "./workspace-identity";
import { journalCaught } from "../journal";
import { onSettingsVisit } from "./settings-loads";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

export type IssueViewMode = "simple" | "detailed";

const STORAGE_KEY = "paws.issueViewMode";

function parseMode(value: string | null | undefined): IssueViewMode {
  if (value === "simple" || value === "detailed") return value;
  return standaloneWorkspace() ? "detailed" : "simple";
}

export function readIssueViewMode(): IssueViewMode {
  try {
    return parseMode(globalThis.localStorage?.getItem(STORAGE_KEY));
  } catch (error) {
    journalCaught(error, "issue-view-preference.read", null);
    return parseMode(null);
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

function issueViewMarkup(): string {
  const mode = readIssueViewMode();
  const options = (["simple", "detailed"] as const)
    .map(
      (value) =>
        `<option value="${value}"${mode === value ? " selected" : ""}>${value === "simple" ? "Simple" : "Detailed"}</option>`,
    )
    .join("");
  return `<div>${settingsSection("Display")}${settingsRow(
    {
      label: "Issue detail view",
      controlId: "issue-view-mode",
      hint: "Both views show the transcript and Closeout checks. Detailed adds setup, agent checks and run details. Saved in this browser only.",
    },
    `<select id="issue-view-mode" aria-describedby="issue-view-mode-hint">${options}</select><p id="issue-view-mode-feedback" class="ds-hint empty:hidden" role="status"></p>`,
  )}</div>`;
}

export function initializeIssueViewPreference(root: HTMLElement): void {
  const appearance = document.createElement("section");
  appearance.className = "adm-appearance";
  renderMarkup(appearance, createElement(AppearanceChoices));
  root.prepend(appearance);
  const section = document.createElement("section");
  renderMarkup(section, issueViewMarkup());
  root.append(section);
  const select = section.querySelector<HTMLSelectElement>("#issue-view-mode")!;
  const feedback = section.querySelector("#issue-view-mode-feedback")!;
  onSettingsVisit("account", (shown) => {
    if (shown) select.value = readIssueViewMode();
  });
  select.addEventListener("change", () => {
    const stored = writeIssueViewMode(parseMode(select.value));
    if (!stored) select.value = readIssueViewMode();
    feedback.textContent = stored ? "" : "This browser could not save your preference.";
  });
}
