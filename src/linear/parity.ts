/* Invariant: The Linear features that must keep working when Linear moves from built-in code to the Linear plugin: where each one lives after the move and which tests show that it still works. It is a deletion list: a line leaves it when a test covers the feature on the plugin path, or when the feature is dropped. */

export type LinearParityHome = "plugin" | "linear-extra" | "core";

export type LinearParityLine = Readonly<{
  id: string;
  feature: string;
  home: LinearParityHome;
  /* Invariant: Repository-relative test files that prove it, e.g. "test/linear-webhook.test.ts". Never empty. */
  checkedBy: readonly string[];
  note?: string;
}>;

export const LINEAR_PARITY: readonly LinearParityLine[] = [
  {
    id: "finding-groups",
    feature:
      "Group review findings by workspace and repository and file follow-up work without Linear.",
    home: "core",
    checkedBy: ["test/finding-groups.test.ts"],
  },
  {
    id: "delegated-children",
    feature: "Delegating a parent starts its open children with their blockers.",
    home: "plugin",
    checkedBy: ["test/source-wiring.test.ts", "test/linear-plugin-watch.test.ts"],
  },
  {
    id: "linear-connected",
    feature:
      "Integrations › Linear shows whether Linear is connected, and Connect and Disconnect work.",
    home: "plugin",
    checkedBy: [
      "test/linear-source.test.ts",
      "test/issue-sources.test.ts",
      "src/dashboard/src/client/issue-sources.test.ts",
    ],
  },
  {
    id: "plugin-split",
    feature: "A split keeps the parent issue open until its parts finish.",
    home: "plugin",
    checkedBy: ["src/loop/issue-split.test.ts"],
  },
  {
    id: "linear-oauth-client-rotation",
    feature:
      "An admin can rotate the Linear OAuth client, and Paws then asks for Linear to be connected again.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "linear-webhook-secret-rotation",
    feature:
      "An admin can rotate the Linear webhook secret, and the next delivery uses the new one without a restart.",
    home: "plugin",
    checkedBy: [
      "test/linear-webhook-secret-settings.test.ts",
      "src/dashboard/src/client/secret-rotation.test.ts",
      "test/linear-source.test.ts",
    ],
  },
  {
    id: "linear-setup-link",
    feature: "The setup link connects Linear on a fresh instance.",
    home: "plugin",
    checkedBy: ["test/browser-onboarding.test.ts", "test/linear-source.test.ts"],
  },
  {
    id: "linear-environment-settings",
    feature:
      "LINEAR_CLIENT_ID, LINEAR_CLIENT_SECRET, LINEAR_WEBHOOK_SECRET and LINEAR_TEAM or LINEAR_TEAM_ID set in the environment win over saved settings.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "linear-environment-workspace",
    feature: "LINEAR_ORGANIZATION_ID ties the instance to one Linear workspace.",
    home: "plugin",
    checkedBy: [
      "test/browser-onboarding.test.ts",
      "test/config.test.ts",
      "test/linear-source.test.ts",
    ],
  },
  {
    id: "linear-updates-levels",
    feature:
      "Linear updates Quiet, Standard and Detailed set how much of the Paws session shows in the Linear session.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },
  {
    id: "linear-updates-member-choice",
    feature:
      "Each member picks their own Linear updates level on Account, or follows the workspace default an admin sets.",
    home: "plugin",
    checkedBy: [
      "test/linear-session-settings.test.ts",
      "test/linear-session-mirror.test.ts",
      "src/dashboard/src/client/linear-settings.test.ts",
    ],
  },
  {
    id: "doctor-linear-client",
    feature: "Doctor shows whether a Linear OAuth client is set (linear-client).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "doctor-linear",
    feature: "Doctor shows whether Paws can reach Linear as its app (linear).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "doctor-linear-workspace",
    feature: "Doctor names the connected Linear workspace (linear-workspace).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "doctor-linear-team",
    feature: "Doctor shows whether the configured Linear team can be read (linear-team).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "doctor-linear-webhook",
    feature: "Doctor shows whether a Linear webhook secret is set (linear-webhook).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "doctor-linear-webhook-delivery",
    feature: "Doctor warns when Linear has turned the webhook off (linear-webhook-delivery).",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts"],
  },
  {
    id: "github-team-mapping",
    feature:
      "Integrations › GitHub links repositories to Linear teams, and a team with linked repositories uses only those.",
    home: "linear-extra",
    checkedBy: ["test/team-repositories.test.ts", "test/source-issue-rules.test.ts"],
  },
  {
    id: "merge-lanes",
    feature:
      "Merge lanes split by Linear project and by who delegated the issue; an issue without a project merges on its own.",
    home: "core",
    checkedBy: [
      "test/merge-settings.test.ts",
      "src/dashboard/src/client/merge-settings-lanes.test.ts",
      "test/source-issue-rules.test.ts",
    ],
  },
  {
    id: "linear-session-finish",
    feature:
      "Merging › When Paws finishes the Linear session picks when the session ends: when the pull request opens, when CI is green, or once comments settle.",
    home: "plugin",
    checkedBy: [
      "test/session-done.test.ts",
      "test/linear-session-mirror.test.ts",
      "src/dashboard/src/client/merge-settings.test.ts",
    ],
  },
  {
    id: "start-linear-session",
    feature:
      "Start Linear session in the dashboard opens a Linear session on the issue and shows the Paws session there.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
    note: "The plugin's start is checked; the dashboard button itself (src/dashboard/src/client/session-start.ts) has no test.",
  },

  {
    id: "session-prompts",
    feature: "A message sent in the Linear session reaches the running work.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },
  {
    id: "session-stop",
    feature: "The stop button in Linear and a /paws stop reply stop the work.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },
  {
    id: "issue-unassigned",
    feature:
      "Removing Paws from the Linear issue stops its work, and the issue keeps its status for a person to decide.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts", "test/source-blocker-holds.test.ts"],
    note: "The plugin acts on Linear's webhook only: a poll can't tell a removal from work a mention started.",
  },
  {
    id: "questions-in-paws-only",
    feature: "With Mirror questions to Linear off, questions are asked and answered in Paws only.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },
  {
    id: "issue-comments",
    feature: "Comments on the Linear issue reach the work.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
    note: "On the plugin path a comment reaches running work only, as a session message does.",
  },
  {
    id: "app-revoked",
    feature:
      "Removing the Paws app in Linear disconnects it and asks for Linear to be connected again.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts", "test/source-events.test.ts"],
  },
  {
    id: "permission-changes",
    feature:
      "A change to the teams the app may read, or to a team's members, makes Paws read access again.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts", "test/source-events.test.ts"],
  },
  {
    id: "app-notifications",
    feature: "Linear app notifications refresh the sessions they are about.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts", "test/source-events.test.ts"],
  },
  {
    id: "catch-up-poll",
    feature: "The catch-up poll finds starts, messages and closed issues that webhooks missed.",
    home: "plugin",
    checkedBy: [
      "test/linear-session-mirror.test.ts",
      "test/issue-provider-contract.test.ts",
      "test/issue-intake.test.ts",
    ],
  },
  {
    id: "repository-from-team",
    feature: "The repository is picked from the repositories linked to the issue's Linear team.",
    home: "plugin",
    checkedBy: [
      "test/team-repositories.test.ts",
      "test/linear-repository-routing.test.ts",
      "test/source-issue-rules.test.ts",
    ],
  },
  {
    id: "repository-from-label",
    feature: "A repo label on the issue picks the repository.",
    home: "plugin",
    checkedBy: [
      "test/linear-repository-routing.test.ts",
      "test/linear-repositories.test.ts",
      "test/source-issue-rules.test.ts",
    ],
  },
  {
    id: "repository-from-mention",
    feature: "[repo=owner/name] in the issue text picks the repository.",
    home: "plugin",
    checkedBy: [
      "test/linear-repositories.test.ts",
      "test/linear-repository-routing.test.ts",
      "test/source-issue-rules.test.ts",
    ],
  },
  {
    id: "blocker-labels",
    feature:
      "A blocker labelled needs runner release or needs deploy holds its dependent until the release runs or the deploy contains it.",
    home: "core",
    checkedBy: ["test/external-blocker-policy.test.ts", "test/source-blocker-holds.test.ts"],
  },
  {
    id: "pull-request-attachment",
    feature: "The Linear issue gets an attachment that links the pull request.",
    home: "plugin",
    checkedBy: ["test/issue-provider-contract.test.ts", "test/linear-issue-attachments.test.ts"],
    note: "The contract only checks that the plugin's call succeeds; what the attachment holds is checked on the old path.",
  },
  {
    id: "decision-rights",
    feature:
      "Only the person who delegated the issue or the Linear project's lead may decide a review bypass or a risk approval.",
    home: "core",
    checkedBy: [
      "src/loop/closeout-bypass.test.ts",
      "src/loop/risk-approval.test.ts",
      "test/linear-project-lead.test.ts",
      "test/source-issue-rules.test.ts",
    ],
  },
  {
    id: "answered-in-paws",
    feature: 'An answer given in Paws shows in Linear as "Answered in Paws by <name>".',
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },

  {
    id: "plan-sub-issues",
    feature: "Paws files a plan's steps as Linear sub-issues in order.",
    home: "plugin",
    checkedBy: [
      "test/follow-up-issues.test.ts",
      "test/linear-sub-issues.test.ts",
      "src/linear/sub-issues.test.ts",
    ],
  },
  {
    id: "finding-issues",
    feature: "Paws files review findings as Linear issues.",
    home: "plugin",
    checkedBy: ["test/follow-up-issues.test.ts", "test/linear-finding-issues.test.ts"],
  },
  {
    id: "repository-suggestions",
    feature: "Linear's repository suggestions pick the repository when nothing else does.",
    home: "plugin",
    checkedBy: [
      "test/source-issue-rules.test.ts",
      "test/linear-repositories.test.ts",
      "test/linear-repository-routing.test.ts",
    ],
  },
  {
    id: "project-overviews",
    feature: "The Linear project's overview goes into the agent's brief.",
    home: "plugin",
    checkedBy: ["test/source-issue-rules.test.ts", "src/loop/notebook-tools.test.ts"],
  },

  {
    id: "start-from-delegation",
    feature: "Delegating a Linear issue to Paws starts the work.",
    home: "core",
    checkedBy: [
      "test/issue-provider-contract.test.ts",
      "test/issue-intake.test.ts",
      "test/linear-session-mirror.test.ts",
    ],
  },
  {
    id: "status-changes",
    feature: "Paws moves the Linear issue's status as the work goes on.",
    home: "core",
    checkedBy: ["test/issue-provider-contract.test.ts", "test/issue-intake.test.ts"],
  },
  {
    id: "session-link",
    feature: "The Linear issue has one link to its Paws session.",
    home: "core",
    checkedBy: ["test/issue-provider-contract.test.ts", "test/linear-session-mirror.test.ts"],
  },
  {
    id: "pull-request-links",
    feature: "The pull request's link also shows in the Linear session.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
    note: "Checks the mirror's link directly, not through the plugin's pull request link call.",
  },
  {
    id: "closing-keyword",
    feature: "The pull request names the Linear issue with a closing keyword.",
    home: "core",
    checkedBy: ["test/issue-provider-contract.test.ts"],
  },
  {
    id: "actor-lookup",
    feature: "Paws finds who delegated the issue in Linear.",
    home: "core",
    checkedBy: ["test/linear-source.test.ts", "test/issue-provider-contract.test.ts"],
  },
  {
    id: "blocking-dependencies",
    feature: "Blocking relations in Linear make the work wait for its blockers.",
    home: "core",
    checkedBy: [
      "test/issue-provider-contract.test.ts",
      "test/issue-intake.test.ts",
      "test/intake-dependencies.test.ts",
    ],
  },
  {
    id: "issue-closed",
    feature: "Closing or cancelling the Linear issue closes its work.",
    home: "core",
    checkedBy: ["test/issue-provider-contract.test.ts", "test/source-events.test.ts"],
  },
  {
    id: "issue-file-inputs",
    feature: "Agents can read images and files linked from the issue description.",
    home: "plugin",
    checkedBy: ["test/linear-source.test.ts", "test/work-files-agent.test.ts"],
  },
];
