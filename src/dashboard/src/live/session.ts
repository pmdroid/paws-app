import type { WorkBrief } from "../../../core";
import {
  itemMirroredSteps,
  itemQuestionRowsSteps,
  personMessageOf,
  questionDeliverySteps,
  itemTrackerSessionSteps,
  sessionActivitySteps,
  trackerLabel,
  trackerName,
  workspaceMemberNamesSteps,
  workStartSteps,
  type Q,
  type Steps,
} from "../../../db";
import type { StatusSessionTimeline } from "../contract";

const QUESTION_STATUSES = new Set(["queued", "open", "answered"]);
const TERMINAL = new Set(["completed", "merged", "cancelled"]);
const iso = (at: number) => new Date(at).toISOString();

export function isPawsSession(item: Parameters<typeof sessionTimelineSteps>[1]) {
  return item.linearIssueId === null && item.sessionKey === null;
}

export function* sessionTimelineSteps(
  q: Q,
  item: {
    id: string;
    sessionKey: string | null;
    linearIssueId: string | null;
    state: string;
    issue?: { provider: string } | null;
    brief?: WorkBrief | null;
  },
): Steps<StatusSessionTimeline> {
  const pawsOnly = isPawsSession(item);
  const issue = item.issue ?? null;
  // Why: Sibling items can share one Linear session, so the page reads only this item's own posts. History lists the Linear posts of other work; what people did from Paws shows here too.
  const own = yield* sessionActivitySteps(q, { itemId: item.id, sessionIds: [] });
  const activities = pawsOnly
    ? own
    : // Why: Paws' own notices have no author, and the page would show them under the agent's name.
      own.filter((entry) => entry.author !== null);
  const finished = TERMINAL.has(item.state);
  // Invariant: A dismissed proposal is terminal but never started: it has no finished session to continue.
  const start = finished ? yield* workStartSteps(q, item.id) : null;
  // Invariant: A merged change has reached its issue, so work of an issue ends there.
  const startable =
    finished &&
    (start === null || start.startedAt !== null) &&
    (item.state !== "merged" || issue === null);
  const questions = yield* itemQuestionRowsSteps(q, item.id);
  const delivery = yield* questionDeliverySteps(
    q,
    questions.filter((question) => question.status === "open").map((question) => question.id),
  );
  const members = questions.some((question) => question.answeredBy !== null)
    ? yield* workspaceMemberNamesSteps(q, null)
    : [];
  const mirror =
    (!pawsOnly || (yield* itemMirroredSteps(q, item.id))) &&
    (yield* itemTrackerSessionSteps(q, item.id)).mirrorQuestions;
  const nameOf = (answeredBy: string | null) =>
    answeredBy === null
      ? null
      : (members.find((member) =>
          answeredBy.startsWith("paws:")
            ? `paws:${member.id}` === answeredBy
            : member.trackerId === answeredBy,
        )?.name ?? null);
  return {
    pawsOnly,
    ...(issue === null ? {} : { tracker: trackerName(trackerLabel(q, { ...item, issue })) }),
    mirrorQuestions: mirror,
    messageItemId: finished && !startable ? null : item.id,
    startFresh: startable,
    activities: activities.map((entry) => {
      const message = entry.author === "person_message" ? personMessageOf(entry.body) : null;
      return {
        kind: entry.kind,
        ...(entry.kind === "thought" && entry.author === null ? { pawsUpdate: true } : {}),
        ...(entry.author === "person_message" ? { personMessage: true } : {}),
        ...(message ? { message } : {}),
        body: entry.body,
        at: iso(entry.createdAt),
      };
    }),
    questions: questions.map((question) => ({
      id: question.id,
      ...(delivery.has(question.id)
        ? { undeliveredTo: delivery.get(question.id)!.undeliveredTo }
        : {}),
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
