import { createGitHubCodeHost } from "./github";
import { createGitHubAccess } from "./github-access";
import { createGitHubIssueCalls } from "./github-issue-calls";
import { createGitHubSetupCalls } from "./github-setup";
import { gitHubDelivery } from "./github-webhook";

/* Invariant: Everything the core uses of GitHub. The core reaches GitHub through this and nothing else. */
export const gitHub = {
  plugin: createGitHubCodeHost,
  connect: createGitHubAccess,
  setup: createGitHubSetupCalls,
  issues: createGitHubIssueCalls,
  delivery: gitHubDelivery,
};
