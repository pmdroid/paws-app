/**
 * The Linear features that must keep working when Linear moves from built-in code to the Linear
 * plugin: where each one lives after the move and which tests show that it still works.
 */

/** `plugin`: the Linear plugin. `linear-extra`: Linear-only work that stays in the Linear module. `core`: Paws itself. */
export type LinearParityHome = "plugin" | "linear-extra" | "core";

export type LinearParityLine = Readonly<{
  id: string;
  feature: string;
  home: LinearParityHome;
  /** Repository-relative test files that prove it, e.g. "test/linear-webhook.test.ts". Empty means the line is open. */
  checkedBy: readonly string[];
  note?: string;
}>;

const OLD_PATH = "Old path only:";

export const LINEAR_PARITY: readonly LinearParityLine[] = [
  // Settings and pages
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
    ],
    note: `${OLD_PATH} the plugin reads the webhook secret from its settings, but no test saves a new one and checks the next delivery.`,
  },
  {
    id: "linear-setup-link",
    feature: "The setup link connects Linear on a fresh instance.",
    home: "plugin",
    checkedBy: ["test/browser-onboarding.test.ts"],
    note: `${OLD_PATH} the plugin's own connect flow is checked in test/linear-source.test.ts, but not through the setup link.`,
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
    checkedBy: ["test/browser-onboarding.test.ts", "test/config.test.ts"],
    note: `${OLD_PATH} the plugin's settings don't read LINEAR_ORGANIZATION_ID.`,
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
      "src/dashboard/src/client/linear-settings.test.ts",
    ],
    note: `${OLD_PATH} the plugin's mirror reads one detail level from its install settings, not each member's choice or the admin's default.`,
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
    checkedBy: ["test/team-repositories.test.ts"],
    note: `${OLD_PATH} the plugin's issue brief carries no Linear team.`,
  },
  {
    id: "merge-lanes",
    feature:
      "Merge lanes split by Linear project and by who delegated the issue; an issue without a project merges on its own.",
    home: "core",
    checkedBy: [
      "test/merge-settings.test.ts",
      "src/dashboard/src/client/merge-settings-lanes.test.ts",
    ],
    note: `${OLD_PATH} the plugin's issue brief carries no Linear project for the lane.`,
  },
  {
    id: "merge-lane-project-overrides",
    feature: "Merging settings can override the lane choices for one Linear project.",
    home: "core",
    checkedBy: [],
    note: "Already retired before the move: saved [merge.projects] choices are ignored and the page has no project lane overrides. Drop this line or decide to bring the feature back.",
  },
  {
    id: "linear-session-finish",
    feature:
      "Merging › When Paws finishes the Linear session picks when the session ends: when the pull request opens, when CI is green, or once comments settle.",
    home: "plugin",
    checkedBy: ["test/session-done.test.ts", "src/dashboard/src/client/merge-settings.test.ts"],
    note: `${OLD_PATH} the plugin's mirror doesn't read this setting.`,
  },
  {
    id: "label-presets",
    feature: "Agents › Label presets: a Linear label on the issue picks an agent preset.",
    home: "plugin",
    checkedBy: [],
    note: "Already retired before the move: presets are now picked by routing rules in .agents/paws.yaml, and no Linear label picks one. Drop this line or decide to bring the feature back.",
  },
  {
    id: "planning-sessions",
    feature: "Experimental › Planning sessions.",
    home: "linear-extra",
    checkedBy: [],
    note: "Already retired before the move: the experimental settings API refuses planningSessions and the planning settings section is retired. Drop this line or decide to bring the feature back.",
  },
  {
    id: "start-linear-session",
    feature:
      "Start Linear session in the dashboard opens a Linear session on the issue and shows the Paws session there.",
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
    note: "The plugin's start is checked; the dashboard button itself (src/dashboard/src/client/session-start.ts) has no test.",
  },

  // Intake and behaviour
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
    id: "issue-comments",
    feature: "Comments on the Linear issue reach the work.",
    home: "linear-extra",
    checkedBy: ["test/linear-poller.test.ts", "test/db-linear-comments.test.ts"],
    note: `${OLD_PATH} the plugin checks a comment delivery's signature but turns it into no event.`,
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
    checkedBy: ["test/linear-notification-context.test.ts"],
    note: `${OLD_PATH} the plugin doesn't act on notifications; test/source-events.test.ts only checks that one resets no access.`,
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
    checkedBy: ["test/team-repositories.test.ts", "test/linear-repository-routing.test.ts"],
    note: `${OLD_PATH} the plugin's issue brief carries no Linear team.`,
  },
  {
    id: "repository-from-label",
    feature: "A repo label on the issue picks the repository.",
    home: "plugin",
    checkedBy: ["test/linear-repository-routing.test.ts", "test/linear-repositories.test.ts"],
    note: `${OLD_PATH} the plugin's issue brief carries no labels.`,
  },
  {
    id: "repository-from-mention",
    feature: "[repo=owner/name] in the issue text picks the repository.",
    home: "plugin",
    checkedBy: ["test/linear-repositories.test.ts", "test/linear-repository-routing.test.ts"],
    note: `${OLD_PATH} no test reads the mention from the plugin's issue brief.`,
  },
  {
    id: "blocker-labels",
    feature:
      "A blocker labelled needs runner release or needs deploy holds its dependent until the release runs or the deploy contains it.",
    home: "core",
    checkedBy: ["test/external-blocker-policy.test.ts"],
    note: `${OLD_PATH} the plugin returns blocker ids without their labels.`,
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
    ],
    note: `${OLD_PATH} the project lead is read from the Linear issue; the plugin's issue brief carries no project lead.`,
  },
  {
    id: "answered-in-paws",
    feature: 'An answer given in Paws shows in Linear as "Answered in Paws by <name>".',
    home: "plugin",
    checkedBy: ["test/linear-session-mirror.test.ts"],
  },

  // Linear-only extras
  {
    id: "plan-sub-issues",
    feature: "Paws files a plan's steps as Linear sub-issues in order.",
    home: "linear-extra",
    checkedBy: ["test/linear-sub-issues.test.ts", "src/linear/sub-issues.test.ts"],
    note: "Tests the Linear module directly; it isn't reached through the plugin.",
  },
  {
    id: "finding-issues",
    feature: "Paws files review findings as Linear issues.",
    home: "linear-extra",
    checkedBy: ["test/linear-finding-issues.test.ts"],
    note: "Tests the Linear module directly; it isn't reached through the plugin.",
  },
  {
    id: "improvement-issues",
    feature: "Paws files improvements as Linear issues.",
    home: "linear-extra",
    checkedBy: ["src/linear/improvement-issues.test.ts"],
    note: "Tests the Linear module directly; it isn't reached through the plugin.",
  },
  {
    id: "repository-suggestions",
    feature: "Linear's repository suggestions pick the repository when nothing else does.",
    home: "linear-extra",
    checkedBy: ["test/linear-repositories.test.ts", "test/linear-repository-routing.test.ts"],
    note: "Tests the Linear module directly; it isn't reached through the plugin.",
  },
  {
    id: "project-overviews",
    feature: "The Linear project's overview goes into the agent's brief.",
    home: "linear-extra",
    checkedBy: ["test/linear-merge-context.test.ts", "test/brief-template.test.ts"],
    note: "Tests the Linear module directly; it isn't reached through the plugin.",
  },

  // Core basics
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
];

/** The lines no test proves yet. */
export function openParityLines(
  lines: readonly LinearParityLine[] = LINEAR_PARITY,
): LinearParityLine[] {
  return lines.filter((line) => line.checkedBy.length === 0);
}
