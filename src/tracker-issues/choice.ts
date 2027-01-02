import { z } from "zod";
import {
  auditWorkspaceAccessSteps,
  githubConnectionSteps,
  issueSourceInstallsSteps,
  lockWorkspacePluginSwitchesSteps,
  readSettingSteps,
  updateSettingSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  workspacePluginSwitchesSteps,
  type Q,
  type Steps,
} from "../db";

const choice = z.object({
  source: z.string(),
  /* Invariant: The connection that the choice was made for. With another one it counts no more. */
  connection: z.string(),
  id: z.string(),
  name: z.string(),
});
const saved = z.object({
  revision: z.number().int().nonnegative(),
  choice: choice.nullable(),
});

const key = (workspaceId: string) => "new-issue-place.v1:" + workspaceId;

/* Why: The trackers that run here. One of them may keep its issues with the code, as GitHub Issues does. */
export type RunningTrackers = { sources: ReadonlySet<string>; byRepository: string | null };

/* Invariant: `connections` names the connection of each tracker that runs, is connected and is on. */
export function* choiceSteps(
  q: Q,
  workspaceId: string,
  { sources, byRepository }: RunningTrackers,
) {
  const stored = yield* readSettingSteps(q, key(workspaceId));
  const { revision, choice: made } = stored
    ? saved.parse(JSON.parse(stored))
    : { revision: 0, choice: null };
  const { off } = yield* workspacePluginSwitchesSteps(q, workspaceId);
  const connections = new Map<string, string>();
  for (const install of yield* issueSourceInstallsSteps(q, workspaceId))
    if (sources.has(install.source) && install.state === "connected" && !install.revokedAt)
      connections.set(
        install.source,
        JSON.stringify([install.id, install.connectedAt, install.account?.id]),
      );
  const host = yield* githubConnectionSteps(q, workspaceId);
  if (byRepository !== null && host?.secret_id && host.installation_id)
    connections.set(byRepository, JSON.stringify([host.installation_id]));
  for (const source of connections.keys())
    if (off.includes("issue-provider:" + source)) connections.delete(source);
  const current = made && connections.get(made.source) === made.connection ? made : null;
  return { revision, choice: current, connections };
}

export const PLACE_CHANGED =
  "The tracker or the place for new issues changed. Refresh and try again.";

/* Security: Only an active admin chooses the place. It is checked again here, after the tracker was asked. */
export function* saveChoiceSteps(
  q: Q,
  actor: { workspaceId: string; userId: string },
  edit: {
    source: string;
    connection: string;
    place: { id: string; name: string } | null;
    expectedRevision: number;
  },
  trackers: RunningTrackers,
  now: number,
): Steps<{ revision: number } | { status: 403 | 409; error: string }> {
  const { workspaceId, userId } = actor;
  // Why: The first concurrent saves have no settings row to lock yet.
  yield* lockWorkspacePluginSwitchesSteps(q, workspaceId);
  const member = yield* workspaceMemberSteps(q, workspaceId, userId);
  if (!workspaceMemberUsable(member) || member.role !== "admin")
    return { status: 403, error: "Workspace admin required." };
  const before = yield* choiceSteps(q, workspaceId, trackers);
  const { source, connection, place, expectedRevision } = edit;
  if (before.revision !== expectedRevision || before.connections.get(source) !== connection)
    return { status: 409, error: PLACE_CHANGED };
  const revision = before.revision + 1;
  const next: z.infer<typeof saved> = {
    revision,
    choice: place && { source, connection, id: place.id, name: place.name },
  };
  yield* updateSettingSteps(q, key(workspaceId), () => JSON.stringify(next), now);
  yield* auditWorkspaceAccessSteps(q, {
    ...{ workspaceId, userId, now, action: "settings.new_issue_place" },
    subject: JSON.stringify({ previous: before.choice, next: next.choice }),
  });
  return { revision };
}
