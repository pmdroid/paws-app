// Invariant: Only these two pages take the browser back from GitHub, and each is a callback URL in the GitHub App.
export const GITHUB_APP_CALLBACK = "/auth/github-app/callback";
export const GITHUB_ATTRIBUTION_CALLBACK = "/auth/github-attribution/callback";

export const gitHubAppMissing = (local = false) =>
  `${local ? "Set up" : "Save"} the GitHub App on the GitHub page in Workspace › Plugins first.`;
