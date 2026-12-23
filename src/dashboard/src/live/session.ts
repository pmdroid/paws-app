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
/** What a person did from the session page: a message, Start fresh, Stop, Pause or Resume. */
const PERSON_ACTION = "paws-action:";
const iso = (at: number) => new Date(at).toISOString();

/**
 * The item's Paws session for the issue page: every question with the name of the person who
 * answered it and, for work with no Linear issue, its own posts, oldest first. History already
 * lists the posts of work that has a Linear session.
 */
export function* sessionTimelineSteps(
  q: Q,
  item: {
    id: string;
    sessionKey: string | null;
    linearIssueId: string | null;
    state: string;
    /** The outside issue the work came from, when it came from one. */
    issue?: { provider: string } | null;
  },
): Steps<StatusSessionTimeline> {
  const pawsOnly = item.linearIssueId === null && item.sessionKey === null;
  /** Work that started in Paws with no source can start a new session fresh. */
  const native = pawsOnly && (item.issue ?? null) === null;
  // Sibling items can share one Linear session, so the page reads only this item's own posts.
  // History lists the Linear posts of other work; what people did from Paws shows here too.
  const own = yield* sessionActivitySteps(q, { itemId: item.id, sessionIds: [] });
  const activities = pawsOnly
    ? own
    : own.filter((entry) => entry.sourceKey.startsWith(PERSON_ACTION));
  const finished = TERMINAL.has(item.state);
  // A dismissed proposal is terminal but never started: it has no finished session to continue.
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
    // Finished work with no Linear session can start fresh; work with an unsupported source
    // keeps its old refusal and shows no box once finished.
    messageItemId: finished && pawsOnly && !startable ? null : item.id,
    startFresh: finished && (!pawsOnly || startable),
    activities: activities.map((entry) => ({
      kind: entry.kind,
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
