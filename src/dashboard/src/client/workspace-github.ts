import { mountGitHubIssues } from "./github-issue-settings";
import { initializeGitHubAppSetup } from "./github-app-setup";
import { initializeCodeHostRepositories } from "./code-host-repositories";
import { mountSecretRotations } from "./secret-rotation";
import { loadWhenShown } from "./settings-loads";
import type { CodeHostGuide } from "../../../plugins";
import { esc } from "./format";
import { pluginHref } from "./plugin-requests";
import { renderMarkup } from "./theme";
import { settingsRow, settingsSection } from "./ui/design-markup";

function appSection(root: HTMLElement, host: CodeHostGuide | undefined) {
  const section = document.createElement("section");
  section.id = "workspace-github-integration";
  section.dataset.settingsPage = "integrations";
  const repositories =
    host && !root.matches("[data-setup-github]")
      ? settingsRow(
          { label: "Repositories", hint: "Choose them on the plugin’s page." },
          `<a class="btn" href="${esc(pluginHref(host.id))}">Choose repositories</a>`,
        )
      : "";
  renderMarkup(
    section,
    `<div>${settingsSection("GitHub")}<div data-github-secrets></div>${repositories}</div>`,
  );
  root.append(section);
}

export function initializeWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  host: CodeHostGuide | undefined,
  localOwner = false,
) {
  loadWhenShown(
    "integrations",
    () =>
      void initializeGitHubAppSetup(
        root,
        csrfToken,
        (hasWebhookSecret) => {
          appSection(root, host);
          if (root.matches("[data-setup-github]")) {
            if (host) initializeCodeHostRepositories(root, csrfToken, host, localOwner);
            return;
          }
          void mountGitHubIssues(root, csrfToken, localOwner);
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
      ),
  );
}
