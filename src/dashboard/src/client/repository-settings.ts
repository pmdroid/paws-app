import { paintSettingsActions, settingsTag } from "./settings-markup";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

const PAWS_YAML = `<span class="mono">.agents/paws.yaml</span>`;
const KEYS = [
  ["Description", "Agents see this when they choose which repository to read.", "description"],
  [
    "VM size",
    "What the repository asks for, its cap and its pin, when an issue gets an issue VM.",
    "vm",
  ],
  ["Rulecheck mode", "Report findings only, or let Rulecheck gate Closeout.", "rulecheck.mode"],
] as const;

function repositoryMarkup(): string {
  return `${settingsSection("What the file sets")}${KEYS.map(([label, hint, key]) =>
    settingsRow({ label, hint }, `<p><span class="mono">${key}</span> in ${PAWS_YAML}</p>`),
  ).join("")}`;
}

export function clearRepositorySettings(): void {
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root) return;
  delete root.dataset.mounted;
  renderMarkup(root, "");
}

/**
 * The Repositories page has no settings of its own: agents may always read the repository and
 * Paws keeps no local mirrors. It points to each repository's `.agents/paws.yaml`.
 */
export function mountRepositorySettings(_engine: string | null): void {
  const root = document.querySelector<HTMLElement>("#repositories-settings");
  if (!root || root.dataset.mounted) return;
  root.dataset.mounted = "true";
  renderMarkup(root, repositoryMarkup());
  paintSettingsActions(settingsTag("From the repository"));
}
