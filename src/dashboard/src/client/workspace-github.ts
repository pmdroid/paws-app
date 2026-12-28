import { mountGitHubIssues } from "./github-issue-settings";
import { envVariable } from "./env-source";
import { initializeGitHubAppSetup } from "./github-app-setup";
import { initializeGitHubRepositorySetup } from "./github-repository-setup";
import { mountSecretRotations } from "./secret-rotation";
import { loadWhenShown } from "./settings-loads";

export function initializeWorkspaceGitHub(
  root: HTMLElement,
  csrfToken: string,
  linear = true,
  localOwner = false,
) {
  loadWhenShown(
    "integrations",
    () =>
      void initializeGitHubAppSetup(root, csrfToken, (sources) => {
        initializeGitHubRepositorySetup(root, csrfToken, linear, localOwner);
        if (root.matches("[data-setup-github]")) return;
        if (!linear) void mountGitHubIssues(root, csrfToken, localOwner);
        const variable = envVariable(sources, "webhookSecret");
        mountSecretRotations(root.querySelector("[data-github-secrets]"), csrfToken, [
          {
            id: "github-webhook",
            label: "Webhook secret",
            path: "/api/workspaces/github-app/webhook-secret",
            fields: [],
            variables: variable ? [variable] : [],
            pendable: true,
            note: "Paws makes a new secret, sends it to GitHub and keeps the old one until GitHub accepts it.",
          },
        ]);
      }),
  );
}
