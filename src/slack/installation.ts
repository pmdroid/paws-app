import { readSettingSteps, type Q, type Steps } from "../db";
import { slackChannelKey } from "./actor";
import {
  installedSlackTokenSteps,
  slackInstallationRevisionSteps,
  slackTeamOwnerSteps,
} from "./oauth";

export type SlackInstallationFacts = {
  teamId: string;
  teamName: string | null;
  botUserId: string;
  ownedByWorkspace: boolean;
  channelId: string | null;
};

type Binding = { teamId?: unknown; channelId?: unknown; generation?: unknown };

export function* slackInstallationFactsSteps(
  q: Q,
  home: string,
  workspaceId: string,
): Steps<SlackInstallationFacts | null> {
  const token = yield* installedSlackTokenSteps(q, home, workspaceId);
  if (!token) return null;
  const team = yield* slackTeamOwnerSteps(q, home, token.teamId);
  const owned = team.owner?.value === workspaceId;
  const generation = owned
    ? yield* slackInstallationRevisionSteps(q, workspaceId, team.owner!.updatedAt)
    : null;
  const stored = yield* readSettingSteps(q, slackChannelKey(workspaceId));
  const binding = stored === null ? null : (JSON.parse(stored) as Binding);
  const bound = binding?.teamId === token.teamId && binding.generation === generation;
  const channelId = bound && typeof binding.channelId === "string" ? binding.channelId : null;
  return {
    teamId: token.teamId,
    teamName: token.teamName ?? null,
    botUserId: token.botUserId,
    ownedByWorkspace: owned,
    channelId,
  };
}
