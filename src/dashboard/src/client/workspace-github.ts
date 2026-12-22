import { envVariable } from "./env-source";
import { initializeGitHubAppSetup } from "./github-app-setup";
import { initializeGitHubRepositorySetup } from "./github-repository-setup";
import { mountSecretRotations } from "./secret-rotation";
import { loadWhenShown } from "./settings-loads";

/** The GitHub section for an admin, on Workspace › Integrations and on the setup screen. */
export function initializeWorkspaceGitHub(root: HTMLElement, csrfToken: string, linear = true) {
  loadWhenShown(
    "integrations",
    () =>
      void initializeGitHubAppSetup(root, csrfToken, (sources) => {
        initializeGitHubRepositorySetup(root, csrfToken, linear);
        if (root.matches("[data-setup-github]")) return;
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
