import type { IssueProviderEvent, IssueSourceContext } from "../../../../src/plugins/api";
import type { LinearAdministration } from "./administration";
import type { IntakePollSource } from "./catchup";
import { isRecord, readNumber, readString } from "./read";
import { sessionCreatedKey } from "./events";
import { assignedSessionKey, REDELEGATION_CHECK_DELAY_MS, reusedSession } from "./redelegation";
import type { LinearSessionMirror } from "./session-mirror";

export type IssueHistory = (
  instance: string,
  issueId: string,
) => Promise<{
  open: boolean;
  latest: { state: string; createdAt: number } | null;
}>;

export function assignmentStarts(options: {
  context: IssueSourceContext;
  poll: IntakePollSource;
  history?: IssueHistory;
  handled?: (instance: string, issueId: string, eventId: string) => Promise<boolean>;
  mirror: LinearSessionMirror;
  create: (issueId: string) => Promise<{ id: string }>;
}) {
  const { state, install } = options.context;
  const sessions = async (issueId: string, viewer: string) =>
    (await options.poll.issueSessions!(issueId, viewer))
      .filter((s) => s.issueId === issueId && !s.endedAtMs && !s.stoppedAtMs)
      .sort((a, b) => b.createdAtMs - a.createdAtMs);
  const key = (issueId: string, at: number) => `assignment:${issueId}:${at}`;
  const pendingKey = (issueId: string) => `pending-assignment:${issueId}`;
  async function pending(issueId: string) {
    const row = await state.get(pendingKey(issueId));
    if (!isRecord(row)) return null;
    return { at: readNumber(row, "at"), session: readString(row, "session") };
  }
  return {
    async reserved(issueId: string, sessionId: string) {
      return (
        (await pending(issueId))?.session === sessionId ||
        (await state.get(assignedSessionKey(sessionId))) !== null
      );
    },
    async events(
      notice: Extract<LinearAdministration, { kind: "notification" }>,
      viewer: string | null,
    ): Promise<IssueProviderEvent[]> {
      if (notice.action !== "issueAssignedToYou" || !viewer || notice.appUserId !== viewer)
        return [];
      const { issueId, createdAtMs: at } = notice;
      const [latest] = await sessions(issueId, viewer);
      const delayed = !latest || reusedSession(latest.createdAtMs, at);
      if (!delayed && latest.stale) return [];
      const actor = notice.actorId ?? latest?.creatorId;
      if (!latest && !actor) return [];
      if (delayed) {
        // Why: A poll during the grace period must not start an old mention under its creator.
        const previous = await pending(issueId);
        if (previous?.at == null || previous.at < at)
          await state.set(pendingKey(issueId), { at, session: latest?.id ?? null });
      }
      return [
        {
          instance: install.instance,
          externalId: issueId,
          key: null,
          event: "start_requested",
          actor: actor ? { id: actor } : null,
          ...(delayed
            ? {
                eventId: key(issueId, at),
                occurredAtMs: at,
                notBeforeMs: at + REDELEGATION_CHECK_DELAY_MS,
              }
            : { eventId: sessionCreatedKey(latest.id), occurredAtMs: latest.createdAtMs }),
        },
      ];
    },
    matches: (issueId: string, eventId: string, at: number) => eventId === key(issueId, at),
    async prepare(issueId: string, eventId: string, at: number, viewer: string) {
      const current = await pending(issueId);
      if (current?.at !== at) return false;
      const history = await options.history?.(install.instance, issueId);
      if (!history || history.open || (history.latest && history.latest.createdAt >= at))
        return false;
      const saved = await state.get(eventId);
      let sessionId: string;
      if (typeof saved === "string") sessionId = saved;
      else {
        const [latest] = await sessions(issueId, viewer);
        if ((latest?.id ?? null) !== current.session) return false;
        if (latest ? !reusedSession(latest.createdAtMs, at) : history.latest?.state !== "cancelled")
          return false;
        // Why: Work can finish before the mirror binds the session.
        const used =
          latest &&
          ((await state.localId("agent-session", latest.id)) ||
            (await state.get(assignedSessionKey(latest.id))) !== null ||
            (await options.handled?.(install.instance, issueId, sessionCreatedKey(latest.id))));
        sessionId = latest && !used ? latest.id : (await options.create(issueId)).id;
        await state.set(eventId, sessionId);
      }
      await state.set(assignedSessionKey(sessionId), at);
      await options.mirror.delegated({ linearSessionId: sessionId, issueId, createdAtMs: at });
      await options.mirror.observeDelegate(issueId, at);
      return true;
    },
  };
}
