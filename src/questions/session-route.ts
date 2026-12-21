import {
  getWorkItem,
  linearQuestionMirrorSteps,
  sessionActivitySteps,
  workspaceMember,
  workspaceMemberNamesSteps,
  workspaceMemberUsable,
  workspaceReachesItemSteps,
  type Db,
  type Q,
  type SessionActivityKind,
  type Steps,
} from "../db";
import { isPawsAnswerKind, pawsOnlySession } from "./answer-route";
import { itemQuestionsSteps, type QuestionKind } from "./store";
import type { QuestionOption } from "./channel";

/**
 * `GET /api/session?item=<id>`: the Paws session of one item. Its activities, every question
 * asked and who answered it, and whether questions also go to the Linear agent session.
 */
export const SESSION_TIMELINE_PATH = "/api/session";

export type SessionTimelineQuestion = {
  id: string;
  kind: QuestionKind;
  body: string;
  options: QuestionOption[];
  status: "queued" | "open" | "answered" | "cancelled";
  /** Answered on the Paws session page with the answer form; link asks use their own card. */
  answerable: boolean;
  answer: string | null;
  answeredBy: string | null;
  /** The answerer's Paws name when a workspace member answered. */
  answeredByName: string | null;
  askedAt: number;
  answeredAt: number | null;
};

export type SessionTimelineActivity = {
  id: number;
  kind: SessionActivityKind;
  body: string;
  at: number;
};

export type SessionTimeline = {
  itemId: string;
  sessionId: string;
  key: string;
  /** The session lives in Paws alone: nothing is posted to Linear. */
  pawsOnly: boolean;
  /** Questions also go to the Linear agent session. Always false for work with no source. */
  mirrorQuestions: boolean;
  activities: SessionTimelineActivity[];
  questions: SessionTimelineQuestion[];
  openQuestionId: string | null;
};

export type SessionTimelineOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  /** Linear sessions the signed-in person can see. */
  sessionIds: readonly string[] | undefined;
};

const NOT_FOUND = "This session is not available.";

/** The session page of one item, for a signed-in member who can see it. */
export async function handleSessionTimeline(
  request: Request,
  options: SessionTimelineOptions,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== SESSION_TIMELINE_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401 });
  if (request.method !== "GET")
    return new Response(null, { status: 405, headers: { allow: "GET" } });
  const itemId = url.searchParams.get("item");
  if (!itemId) return Response.json({ error: "Name an item." }, { status: 400 });
  const member = await workspaceMember(store, principal.workspaceId, principal.userId);
  if (!workspaceMemberUsable(member)) return Response.json({ error: NOT_FOUND }, { status: 404 });
  const item = await getWorkItem(store, itemId);
  if (item === null) return Response.json({ error: NOT_FOUND }, { status: 404 });
  const viewer = { workspaceId: principal.workspaceId, sessionIds };
  if (!(await store.run((q) => workspaceReachesItemSteps(q, item, viewer))))
    return Response.json({ error: NOT_FOUND }, { status: 404 });
  const timeline = await store.run((q) => sessionTimelineSteps(q, principal.workspaceId, item));
  return Response.json(timeline, { headers: { "cache-control": "no-store" } });
}

/** One item's Paws session. Answerers are named from `workspaceId`'s members. */
function sessionTimelineSteps(
  q: Q,
  workspaceId: string | null,
  item: {
    id: string;
    sessionId: string;
    sessionKey: string | null;
    linearIssueId: string | null;
    key: string;
  },
): Steps<SessionTimeline> {
  const pawsOnly = pawsOnlySession(item);
  return (function* () {
    const sessions = [...new Set([item.sessionId, item.sessionKey ?? item.sessionId])];
    const activities = yield* sessionActivitySteps(q, { itemId: item.id, sessionIds: sessions });
    const questions = yield* itemQuestionsSteps(q, item.id);
    const members = yield* workspaceMemberNamesSteps(q, workspaceId);
    const mirror = yield* linearQuestionMirrorSteps(q);
    const nameOf = (answeredBy: string | null): string | null => {
      if (answeredBy === null) return null;
      const member = answeredBy.startsWith("paws:")
        ? members.find((entry) => `paws:${entry.id}` === answeredBy)
        : members.find((entry) => entry.linearUserId === answeredBy);
      return member?.name ?? null;
    };
    const open = questions.findLast((question) => question.status === "open") ?? null;
    return {
      itemId: item.id,
      sessionId: item.sessionId,
      key: item.key,
      pawsOnly,
      mirrorQuestions: !pawsOnly && mirror,
      activities: activities.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        body: entry.body,
        at: entry.createdAt,
      })),
      questions: questions.map((question) => ({
        id: question.id,
        kind: question.kind,
        body: question.body,
        options: question.options,
        status: question.status,
        answerable: question.status === "open" && isPawsAnswerKind(question.kind),
        answer: question.answer,
        answeredBy: question.answeredBy,
        answeredByName: nameOf(question.answeredBy),
        askedAt: question.createdAt,
        answeredAt: question.answeredAt,
      })),
      openQuestionId: open?.id ?? null,
    };
  })();
}
