import {
  createGitHubAccess,
  createGitHubCodeHost,
  createGitHubIssueCalls,
  createGitHubSetupCalls,
  gitHubDelivery,
} from "./host";

/* Invariant: Everything the core uses of GitHub. The core reaches GitHub through this and nothing else. */
export const gitHub = {
  plugin: createGitHubCodeHost,
  connect: createGitHubAccess,
  setup: createGitHubSetupCalls,
  issues: createGitHubIssueCalls,
  delivery: gitHubDelivery,
};
