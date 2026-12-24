import {
  delegationParentTaskKeySteps,
  ensureLinearSessionSteps,
  workItemForSessionSteps,
  type Db,
  type Q,
  type Steps,
  type StoredLinearSession,
} from "../db";
import { linearTeamKey, type AcceptedLinearEvent } from "../linear";

export function legacySessionTeam(identifier: string | null) {
  return linearTeamKey(identifier) ?? "this team";
}

export function* recordLinearSessionEventSteps(
  q: Q,
  event: AcceptedLinearEvent,
  now: number,
): Steps<StoredLinearSession | null> {
  const input = linearSessionInput(event, now);
  return input ? yield* ensureLinearSessionSteps(q, input) : null;
}

type LinearSessionInput = Parameters<typeof ensureLinearSessionSteps>[1];

function linearSessionInput(event: AcceptedLinearEvent, now: number): LinearSessionInput | null {
  if (!event.sessionId) return null;
  const raw: unknown = JSON.parse(event.payload);
  const payload = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    sessionId: event.sessionId,
    issueId: event.issueId,
    organizationId: typeof payload.organizationId === "string" ? payload.organizationId : null,
    appUserId: typeof payload.appUserId === "string" ? payload.appUserId : null,
    creatorId: linearSessionCreatorId(event),
    now,
  };
}

export function linearSessionCreatorId(event: AcceptedLinearEvent): string | null {
  const raw: unknown = JSON.parse(event.payload);
  const payload = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const session =
    payload["agentSession"] && typeof payload["agentSession"] === "object"
      ? (payload["agentSession"] as Record<string, unknown>)
      : {};
  const creator =
    session["creator"] && typeof session["creator"] === "object"
      ? (session["creator"] as Record<string, unknown>)
      : {};
  const id =
    typeof session["creatorId"] === "string"
      ? session["creatorId"]
      : typeof creator["id"] === "string"
        ? creator["id"]
        : null;
  return id !== null && id === payload["appUserId"] ? null : id;
}

export async function sessionTaskKey(store: Db, session: StoredLinearSession): Promise<string> {
  const delegationId =
    (await store.run((q) => workItemForSessionSteps(q, session.sessionId)))?.delegationId ??
    session.delegationId;
  if (delegationId) {
    const taskKey = await store.run((q) => delegationParentTaskKeySteps(q, delegationId));
    if (taskKey && !taskKey.startsWith("webhook-intake:")) return taskKey;
  }
  return `session:${session.sessionId}`;
}
