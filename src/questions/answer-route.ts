import { createHash } from "node:crypto";
import {
  workspaceMemberUsable,
  auditWorkspaceAccess,
  cancelUnhandledJobSteps,
  enqueueCommandJob,
  getWorkItem,
  linearSessionClientIdSteps,
  sourcelessItemDeciderSteps,
  workspaceMember,
  workspaceReachesItemSteps,
  workspaceSessionIdsSteps,
  type Db,
  type Job,
} from "../db";
import { canAnswer } from "./answerers";
import { getQuestionSteps, type QuestionKind } from "./store";

export const QUESTION_ANSWER_PATH = "/api/questions/answer";

const MAX_ANSWER = 10_000;

const PAWS_ANSWER_KINDS = [
  "agent",
  "clarification",
  "repository",
  "runner-wait",
  "runner-repository",
  "time-limit",
  "closeout-help",
  "ci-help",
  "plan-approval",
  "split",
  "push-outage",
  "policy-outage",
] as const;

type PawsAnswerKind = (typeof PAWS_ANSWER_KINDS)[number];

export const isPawsAnswerKind = (kind: QuestionKind): kind is PawsAnswerKind =>
  (PAWS_ANSWER_KINDS as readonly QuestionKind[]).includes(kind);

const NOT_WAITING = "This question is no longer waiting";
const REFUSED = "You cannot answer this question.";

export const pawsAnswerNote = (name: string, answer: string): string =>
  `Answered in Paws by ${name}: ${answer}`;

export type QuestionAnswer = (input: {
  questionId: string;
  answer: string;
  answeredBy: string;
  answeredByName: string;
  note?: string;
}) => Promise<"answered" | "rejected">;

export type QuestionAnswerOptions = {
  store: Db;
  principal: { workspaceId: string; userId: string } | undefined;
  sessionIds: readonly string[] | undefined;
  submit: QuestionAnswer;
  now?: () => number;
  queue?: boolean;
};

export const QUESTION_ANSWER_JOB = "question.answer";

type QueuedAnswer = { questionId: string; answer: string; workspaceId: string; userId: string };

type Permission =
  | { status: "waiting" }
  | { status: "not_answerable" }
  | { status: "refused"; subject: string }
  | { status: "allowed"; linearUserId: string; name: string };

async function answerPermission(
  store: Db,
  questionId: string,
  principal: { workspaceId: string; userId: string },
  sessionIds: readonly string[],
): Promise<Permission> {
  const question = await store.run((q) => getQuestionSteps(q, questionId));
  const item = question ? await getWorkItem(store, question.itemId) : null;
  if (question?.status !== "open" || item === null) return { status: "waiting" };
  // Work with no Linear session is answered on the Paws session page.
  const pawsOnly = pawsOnlySession(item);
  const viewer = { workspaceId: principal.workspaceId, sessionIds };
  if (!(await store.run((q) => workspaceReachesItemSteps(q, item, viewer))))
    return { status: "waiting" };
  const kind = question.kind;
  if (!isPawsAnswerKind(kind)) return { status: "not_answerable" };
  const member = await workspaceMember(store, principal.workspaceId, principal.userId);
  const answeredBy = member?.linearUserId ?? (pawsOnly ? pawsAnswererId(principal.userId) : null);
  const refused = { status: "refused", subject: `${item.key} ${kind}` } as const;
  if (!workspaceMemberUsable(member) || !answeredBy || !canAnswer({ kind }, { id: answeredBy }))
    return refused;
  // Work with no issue is decided by the person who started it and the workspace's admins.
  if (
    pawsOnly &&
    item.issue === null &&
    !(await store.run((q) =>
      sourcelessItemDeciderSteps(q, {
        itemId: item.id,
        workspaceId: principal.workspaceId,
        userId: principal.userId,
      }),
    ))
  )
    return refused;
  return { status: "allowed", linearUserId: answeredBy, name: member.name };
}

/**
 * Whether the item's session lives in Paws alone: it has no Linear issue and no Linear agent
 * session, so its questions are asked and answered on the Paws session page only.
 */
export const pawsOnlySession = (item: {
  linearIssueId: string | null;
  sessionKey: string | null;
}): boolean => item.linearIssueId === null && item.sessionKey === null;

/** Who answered, for a member with no Linear account: their Paws account. */
export const pawsAnswererId = (userId: string): string => `paws:${userId}`;

export async function applyQueuedAnswer(
  store: Db,
  payload: unknown,
  submit: QuestionAnswer,
  now: () => number = Date.now,
): Promise<"answered" | "rejected" | "refused" | "retry"> {
  const value = (payload ?? {}) as Partial<Record<keyof QueuedAnswer, unknown>>;
  const { questionId, answer, workspaceId, userId } = value;
  if (
    typeof questionId !== "string" ||
    typeof answer !== "string" ||
    typeof workspaceId !== "string" ||
    typeof userId !== "string"
  )
    return "rejected";
  const question = await store.run((q) => getQuestionSteps(q, questionId));
  const sessionIds = question
    ? await store.run(function* (q) {
        const clientId = yield* linearSessionClientIdSteps(q, question.sessionId);
        return clientId ? yield* workspaceSessionIdsSteps(q, workspaceId, userId, clientId) : [];
      })
    : [];
  const permission = await answerPermission(store, questionId, { workspaceId, userId }, sessionIds);
  if (permission.status === "refused") {
    await auditWorkspaceAccess(store, {
      workspaceId,
      userId,
      action: "question.refused",
      subject: permission.subject,
      now: now(),
    });
    return "refused";
  }
  if (permission.status !== "allowed") return "rejected";
  const result = await submit({
    questionId,
    answer,
    answeredBy: permission.linearUserId,
    answeredByName: permission.name,
  });
  if (result === "answered") return result;
  // Still open: this worker could not apply it yet (no live agent during replacement).
  return (await store.run((q) => getQuestionSteps(q, questionId)))?.status === "open"
    ? "retry"
    : "rejected";
}

/**
 * Job handler for a queued answer. An answer the worker could not apply while the question is
 * still open throws, so the job retries; a refused or superseded one cancels its job, so the
 * same answer sent again is checked afresh. An applied answer's finished job absorbs replays.
 */
export async function runQueuedAnswer(
  store: Db,
  job: Job,
  submit: QuestionAnswer,
  now: () => number = Date.now,
): Promise<"answered" | "rejected" | "refused"> {
  const outcome = await applyQueuedAnswer(store, job.payload, submit, now);
  if (outcome === "retry") throw new Error("The question is still open; the answer is retried");
  if (outcome !== "answered")
    await store.run((q) => cancelUnhandledJobSteps(q, job, `Refused: ${outcome}`, now()));
  return outcome;
}

export async function handleQuestionAnswer(
  request: Request,
  options: QuestionAnswerOptions,
): Promise<Response | null> {
  if (new URL(request.url).pathname !== QUESTION_ANSWER_PATH) return null;
  const { store, principal, sessionIds } = options;
  if (principal === undefined || sessionIds === undefined)
    return Response.json({ error: "Sign in to Paws." }, { status: 401 });
  if (request.method !== "POST")
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  const body = (await request.json().catch(() => null)) as {
    questionId?: unknown;
    answer?: unknown;
  } | null;
  const answer = typeof body?.answer === "string" ? body.answer.trim() : "";
  if (
    typeof body?.questionId !== "string" ||
    typeof body.answer !== "string" ||
    answer === "" ||
    body.answer.length > MAX_ANSWER
  )
    return Response.json({ error: "Send a question and an answer." }, { status: 400 });
  const questionId = body.questionId;
  const permission = await answerPermission(store, questionId, principal, sessionIds);
  if (permission.status === "waiting")
    return Response.json({ error: NOT_WAITING }, { status: 409 });
  if (permission.status === "not_answerable")
    return Response.json({ error: "Answer this on the issue page" }, { status: 400 });
  if (permission.status === "refused") {
    await auditWorkspaceAccess(store, {
      workspaceId: principal.workspaceId,
      userId: principal.userId,
      action: "question.refused",
      subject: permission.subject,
      now: (options.now ?? Date.now)(),
    });
    return Response.json({ error: REFUSED }, { status: 403 });
  }
  if (options.queue) {
    const queued: QueuedAnswer = {
      questionId,
      answer,
      workspaceId: principal.workspaceId,
      userId: principal.userId,
    };
    const digest = createHash("sha256").update(answer).digest("hex");
    const at = (options.now ?? Date.now)();
    await enqueueCommandJob(store, {
      queue: QUESTION_ANSWER_JOB,
      jobKey: `${QUESTION_ANSWER_JOB}:${questionId}:${principal.userId}:${digest}`,
      payload: queued,
      now: at,
      runAt: at,
    });
    return Response.json({ ok: true, queued: true });
  }
  const result = await options.submit({
    questionId,
    answer,
    answeredBy: permission.linearUserId,
    answeredByName: permission.name,
  });
  if (result === "answered") return Response.json({ ok: true });
  return Response.json({ error: NOT_WAITING }, { status: 409 });
}
