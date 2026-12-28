import {
  createGitHubAccess,
  createGitHubCodeHost,
  createGitHubIssueCalls,
  createGitHubSetupCalls,
  gitHubDelivery,
} from "./host";
import type { CodeHostParts } from "../../../src/plugins/api";
import { useHost } from "./runtime";

/* Invariant: Everything the core uses of GitHub. The core reaches GitHub through this and nothing else. */
export const gitHub = {
  plugin: createGitHubCodeHost,
  connect({ host, resolve }) {
    useHost(host);
    return createGitHubAccess(resolve);
  },
  setup: createGitHubSetupCalls,
  issues: createGitHubIssueCalls,
  delivery: gitHubDelivery,
} satisfies CodeHostParts;

export default function plugin() {
  return Object.freeze({
    ...createGitHubCodeHost(),
    parts: gitHub,
  });
}
