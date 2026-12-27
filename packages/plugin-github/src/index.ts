import {
  createGitHubAccess,
  createGitHubCodeHost,
  createGitHubIssueCalls,
  createGitHubSetupCalls,
  gitHubDelivery,
} from "./host";
import { GITHUB_ENGINE_VERSION } from "./engine-version";

/* Invariant: Everything the core uses of GitHub. The core reaches GitHub through this and nothing else. */
export const gitHub = {
  plugin: createGitHubCodeHost,
  connect: createGitHubAccess,
  setup: createGitHubSetupCalls,
  issues: createGitHubIssueCalls,
  delivery: gitHubDelivery,
};

export default function plugin() {
  return Object.freeze({
    ...createGitHubCodeHost(),
    engine: gitHub,
    engineVersion: GITHUB_ENGINE_VERSION,
  });
}
