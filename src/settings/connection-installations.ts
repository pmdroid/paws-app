import { pawsPaths } from "../config";
import type { InstalledApp, InstalledApps } from "../connections";
import { readCredentialSteps } from "../credentials";
import {
  githubInstallationFactsSteps,
  linearInstallationFactsSteps,
  type Db,
  type GithubInstallationFacts,
  type LinearInstallationFacts,
} from "../db";
import { slackInstallationFactsSteps, type SlackInstallationFacts } from "../slack";

const MANAGE = "/workspace/integrations";

type Base = Omit<InstalledApp, "status" | "detail" | "manage">;

const verdict = (base: Base, status: InstalledApp["status"], detail: string | null) =>
  ({ ...base, status, detail, manage: MANAGE }) satisfies InstalledApp;

function linearApp(facts: LinearInstallationFacts | null, installed: boolean): InstalledApp {
  const base: Base = {
    source: "linear",
    externalInstallationId: facts?.organizationId ?? null,
    organization: facts && { id: facts.organizationId, name: facts.organizationName },
    account: { type: "linear_app", id: null },
    connectedBy: null,
    scope: {
      kind: "linear_teams",
      allPublicTeams: facts?.allPublicTeams ?? null,
      teams: facts?.teams ?? [],
    },
  };
  if (facts === null || !installed)
    return verdict(base, "missing", "Paws has no Linear app installation. Connect Linear.");
  if (facts.revoked)
    return verdict(base, "revoked", "The Linear app was removed. Reconnect it in Integrations.");
  if (facts.here === null)
    return facts.elsewhere
      ? verdict(base, "mismatched", "The Linear app is installed in another organization.")
      : verdict(base, "unverified", "Paws hasn't seen the Linear app in this organization yet.");
  if (facts.personLogin)
    return verdict(base, "unverified", "Paws saw a person's Linear sign-in, not the app.");
  return verdict(
    { ...base, account: { type: "linear_app", id: facts.here.appUserId } },
    "active",
    null,
  );
}

function githubApp(facts: GithubInstallationFacts | null): InstalledApp {
  const repositories = facts?.repositories ?? [];
  const owners = [...new Set(repositories.map((name) => name.split("/")[0]!.toLowerCase()))];
  const installationId = facts?.installationId ?? null;
  const base: Base = {
    source: "github",
    externalInstallationId: installationId,
    organization: owners.length === 1 ? { id: owners[0]!, name: owners[0]! } : null,
    account: { type: "github_app_installation", id: installationId },
    connectedBy: facts?.connectedBy ?? null,
    scope: { kind: "github_repositories", repositories },
  };
  if (facts === null || installationId === null)
    return verdict(base, "missing", "Install the GitHub App in Integrations.");
  if (!facts.verified)
    return verdict(base, "unverified", "Finish connecting the GitHub App in Integrations.");
  return verdict(base, "active", null);
}

function slackApp(facts: SlackInstallationFacts | null): InstalledApp {
  const base: Base = {
    source: "slack",
    externalInstallationId: facts?.teamId ?? null,
    organization: facts && { id: facts.teamId, name: facts.teamName },
    account: { type: "slack_bot", id: facts?.botUserId ?? null },
    connectedBy: null,
    scope: { kind: "slack_channel", channelId: facts?.channelId ?? null },
  };
  if (facts === null) return verdict(base, "missing", "Add Paws to Slack in Integrations.");
  if (!facts.ownedByWorkspace)
    return verdict(base, "mismatched", "Another Paws workspace owns this Slack installation.");
  return verdict(base, "active", null);
}

export function installedApps(db: Db, home: string): InstalledApps {
  const { secretsDir } = pawsPaths(home);
  return (workspaceId) =>
    db.run(function* (q) {
      const linear = yield* linearInstallationFactsSteps(q, workspaceId);
      const token = (yield* readCredentialSteps(q, secretsDir, "linear")) !== null;
      const github = yield* githubInstallationFactsSteps(q, workspaceId);
      const slack = yield* slackInstallationFactsSteps(q, home, workspaceId);
      return [linearApp(linear, token), githubApp(github), slackApp(slack)];
    });
}
