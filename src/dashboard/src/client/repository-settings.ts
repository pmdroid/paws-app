import { renderMarkup } from "./theme";

const PAWS_YAML_NOTE =
  '<p class="sub text-muted-foreground">VM size, Rulecheck mode and description are set in each repository\'s <code>.agents/paws.yaml</code>.</p>';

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
  renderMarkup(root, PAWS_YAML_NOTE);
}
