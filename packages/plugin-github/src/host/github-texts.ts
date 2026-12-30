import type { CodeHostTexts } from "../../../../src/plugins/api";

export const GITHUB_TEXTS: CodeHostTexts = {
  health: {
    app: "Save the GitHub App through the setup link or on the GitHub page in Workspace › Plugins (docs/github-app.md).",
    webhook:
      "Enable the GitHub App webhook at the Webhook URL on the GitHub plugin's page with the secret saved in Paws and the Check runs, Check suites, Statuses, Pull requests, Pull request reviews, Pull request review comments, Issue comments and Merge groups events (docs/github-app.md).",
    withoutWebhook:
      "no signed GitHub webhook has arrived; without webhooks no work starts from GitHub issues, and comments on pull requests don't reach the agent (docs/webhook-address.md)",
  },
  connectionMissing: (installation) => ({
    title: `The GitHub App installation ${installation} no longer exists`,
    detail:
      "Every GitHub call for this workspace fails with 404. Install the GitHub App again, or connect it again on the plugin's page.",
  }),
  callsLow({ connection, resource, left, limit, until, callers }) {
    const top = callers.slice(0, 3).map(({ name, calls }) => `${name} (${calls})`);
    return {
      title: `GitHub ${resource} budget for installation ${connection} is at ${left} of ${limit}${until === null ? "" : ` until ${until}`}`,
      detail: `Top GitHub callers in the last hour: ${top.length > 0 ? top.join(", ") : "none recorded"}.`,
    };
  },
};
