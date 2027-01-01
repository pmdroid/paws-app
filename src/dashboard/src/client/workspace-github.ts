import { initializeGitHubAppSetup } from "./github-app-setup";
import { initializeCodeHostRepositories } from "./code-host-repositories";
import { mountSecretRotations } from "./secret-rotation";
import type { CodeHostSetupGuide } from "../../../plugins";
import { renderMarkup } from "./theme";
import { settingsSection } from "./ui/design-markup";

function appSection(root: HTMLElement, host: CodeHostSetupGuide) {
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  renderMarkup(section, `<div>${settingsSection(host.label)}<div data-github-secrets></div></div>`);
  root.append(section);
}

/* Invariant: The code host's app first. Its repositories follow once the app is saved. */
export function initializeWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  host: CodeHostSetupGuide,
  localOwner = false,
) {
  void initializeGitHubAppSetup(
    root,
    csrfToken,
    (hasWebhookSecret) => {
      const setup = root.matches("[data-setup-github]");
      if (!setup) appSection(root, host);
      initializeCodeHostRepositories(root, csrfToken, host, localOwner);
      if (setup) {
        appSection(root.querySelector<HTMLElement>("[data-host-credentials]")!, host);
        return;
      }
      if (!hasWebhookSecret) return;
      mountSecretRotations(root.querySelector("[data-github-secrets]"), csrfToken, [
        {
          id: "github-webhook",
          label: "Webhook secret",
          path: "/api/workspaces/github-app/webhook-secret",
          fields: [],
          pendable: true,
          note: "Paws makes a new secret, sends it to GitHub and keeps the old one until GitHub accepts it.",
        },
      ]);
    },
    localOwner,
  );
}
