import type { HostRepositorySetup } from "../../../../src/plugins/api";
import { createFetchGitHubClient, type GitHubClient } from "../github";
import { discoverGitHubInstallation } from "./github-installation";
import { verifyGitHubInstallation } from "./github-installation-verify";
import { githubRepositoryChoices } from "./github-repository-choices";

export function createGitHubRepositorySetup(http?: typeof fetch): HostRepositorySetup {
  const within = (signal: AbortSignal, init: RequestInit = {}): GitHubClient =>
    createFetchGitHubClient((url, request) =>
      (http ?? fetch)(String(url), { ...request, ...init, signal }),
    );
  // Security: These carry a person's own sign-in, so they never follow a redirect.
  const asPerson = (signal: AbortSignal) => within(signal, { redirect: "error" });
  return {
    text: {
      app: "GitHub App",
      steps: {
        connect: {
          title: "Connect the GitHub App",
          hint: "Paws's GitHub App must be installed on the organization or account whose repositories it will work on. Installing it needs an owner of that organization; connecting it here needs only read access to those repositories.",
        },
        repositories: {
          title: "Choose repositories",
          hint: "Every member can start work on every repository you choose.",
        },
      },
      permissionsUrl: "https://github.com/settings/installations",
    },
    discover: (app, repositories, signal) =>
      discoverGitHubInstallation(within(signal), app, repositories, signal),
    verify: (app, repositories, userToken, signal) =>
      verifyGitHubInstallation(asPerson(signal), app, repositories, userToken, signal),
    choices: (app, userToken, selected, signal) =>
      githubRepositoryChoices(asPerson(signal), app, userToken, selected, signal),
  };
}
