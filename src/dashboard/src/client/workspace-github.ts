import { mountGitHubIssues } from "./github-issue-settings";
import { initializeGitHubAppSetup } from "./github-app-setup";
import { initializeGitHubRepositorySetup } from "./github-repository-setup";
import { mountSecretRotations } from "./secret-rotation";
import { loadWhenShown } from "./settings-loads";

export function initializeWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  localOwner = false,
) {
  loadWhenShown(
    "integrations",
    () =>
      void initializeGitHubAppSetup(
        root,
        csrfToken,
        (hasWebhookSecret) => {
          initializeGitHubRepositorySetup(root, csrfToken, localOwner);
          if (root.matches("[data-setup-github]")) return;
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
