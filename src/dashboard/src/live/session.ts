import {
  itemQuestionRowsSteps,
  linearQuestionMirrorSteps,
  sessionActivitySteps,
  workspaceMemberNamesSteps,
  workStartSteps,
  type Q,
  type Steps,
} from "../../../db";
import type { StatusSessionTimeline } from "../contract";

const QUESTION_STATUSES = new Set(["queued", "open", "answered"]);
const TERMINAL = new Set(["completed", "merged", "cancelled"]);
const PERSON_ACTION = "paws-action:";
const iso = (at: number) => new Date(at).toISOString();

export function* sessionTimelineSteps(
  q: Q,
  item: {
    id: string;
    sessionKey: string | null;
    linearIssueId: string | null;
    state: string;
    issue?: { provider: string } | null;
  },
): Steps<StatusSessionTimeline> {
  const pawsOnly = item.linearIssueId === null && item.sessionKey === null;
  const native = pawsOnly && (item.issue ?? null) === null;
  // Why: Sibling items can share one Linear session, so the page reads only this item's own posts. History lists the Linear posts of other work; what people did from Paws shows here too.
  const own = yield* sessionActivitySteps(q, { itemId: item.id, sessionIds: [] });
  const activities = pawsOnly
    ? own
    : own.filter((entry) => entry.sourceKey.startsWith(PERSON_ACTION));
  const finished = TERMINAL.has(item.state);
  // Invariant: A dismissed proposal is terminal but never started: it has no finished session to continue.
  const start = native && finished ? yield* workStartSteps(q, item.id) : null;
  const startable = native && (start === null || start.startedAt !== null);
  const questions = yield* itemQuestionRowsSteps(q, item.id);
  const members = questions.some((question) => question.answeredBy !== null)
    ? yield* workspaceMemberNamesSteps(q, null)
    : [];
  const mirror = pawsOnly ? false : yield* linearQuestionMirrorSteps(q);
  const nameOf = (answeredBy: string | null) =>
    answeredBy === null
      ? null
      : (members.find((member) =>
          answeredBy.startsWith("paws:")
            ? `paws:${member.id}` === answeredBy
            : member.linearUserId === answeredBy,
        )?.name ?? null);
  return {
    pawsOnly,
    mirrorQuestions: mirror,
    messageItemId: finished && pawsOnly && !startable ? null : item.id,
    startFresh: finished && (!pawsOnly || startable),
    activities: activities.map((entry) => ({
      kind: entry.kind,
      ...(entry.sourceKey.startsWith("paws-action:message:") ||
      entry.sourceKey.startsWith("paws-action:message-queued:")
        ? { personMessage: true }
        : {}),
      body: entry.body,
      at: iso(entry.createdAt),
    })),
    questions: questions.map((question) => ({
      id: question.id,
      body: question.body,
      status:
        question.cancelledAt !== null || !QUESTION_STATUSES.has(question.status)
          ? "cancelled"
          : (question.status as "queued" | "open" | "answered"),
      answer: question.answer,
      answeredByName: nameOf(question.answeredBy),
      askedAt: iso(question.createdAt),
      answeredAt: question.answeredAt === null ? null : iso(question.answeredAt),
    })),
  };
}
