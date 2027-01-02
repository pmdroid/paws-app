import { journal, journalCaught } from "../journal";
import { incrementCounter, type MetricsRecorder } from "../metrics";
import { jsonResponse, readBoundedJson } from "../webhook-body";
import { z } from "zod";
import {
  answerExecutionSteps,
  lockRunExecutionSteps,
  personMessageBody,
  runExecutionSteps,
  runnerAnswer,
  runnerWorkAssignmentSteps,
  type RunnerExecutionResult,
  drainRunnerOutOfMemorySteps,
  emitJobReady,
  finishSessionMessageSteps,
  getSessionMessageByKeySteps,
  getWorkItemSteps,
  recordSessionActionSteps,
  workspaceMemberSteps,
  workspaceMemberUsable,
  pawsWorkInWorkspaceSteps,
  followUpAccessibleSteps,
  insertRunnerFollowUpSteps,
  insertRunnerQuestionAnswerSteps,
  insertRunnerResultSteps,
  itemRunnerFollowUpTargetSteps,
  recordAgentUsageSteps,
  recordRunnerAgentUsageSteps,
  runnerEventPageSteps,
  runnerFollowUpsAfterSteps,
  runnerLeaseCutoff,
  runnerQuestionAnswersAfterSteps,
  runnerResultForCommandSteps,
  runnerResultMatchesSteps,
  storedRunnerAnswerSteps,
  storedRunnerEventSteps,
  unansweredRunnerQuestionsSteps,
  runCommitPublishedSteps,
  type Steps,
  type Q,
  type Db,
} from "../db";
import {
  RUNNER_RESULT_BODY_LIMIT,
  RunnerResultSchema,
  RUNNER_QUESTION_EVENT_TYPES,
  runnerAccountEchoed,
  withRejectedFields,
  type RunnerCommand,
  type RunnerProfile,
  type RunnerResult,
  withSignedOutAuth,
  runnerRefusal,
} from "../runner-protocol";
import { RunnerWorkFencedError, runnerFailureStatus, type RunnerWork } from "../runner-work";

const integer = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const resultInput = z.strictObject({ generation: integer, result: RunnerResultSchema });
const answerInput = z.strictObject({
  generation: integer,
  after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

function followUpsSupported(version: string | null): boolean {
  const parts = version
    ?.match(/^(\d+)\.(\d+)\.(\d+)/)
    ?.slice(1)
    .map(Number);
  if (!parts) return false;
  const [major, minor, patch] = parts as [number, number, number];
  return major > 0 || minor > 1 || (minor === 1 && patch >= 12);
}

/* Invariant: Settles the account, the model and the usage of an agent's turn, in the transaction that saves its answer. */
export type SettleTurnSteps = (
  q: Q,
  ended: {
    commandId: string;
    runnerId: string;
    profile: RunnerProfile;
    result: RunnerResult;
    finishedAt: number;
  },
) => Steps<unknown>;

const QUESTION_TYPES = RUNNER_QUESTION_EVENT_TYPES;

type ResultCommand = Extract<RunnerCommand, { type: "run" | "checks" | "review" }>;

export function* recordRunnerResultSteps(
  q: Q,
  input: {
    runnerId: string;
    runId: string;
    generation: number;
    command: ResultCommand;
    result: RunnerResult;
    payload: string;
    at: number;
    incrementUsage?: MetricsRecorder["incrementCounter"];
    settleTurnSteps?: SettleTurnSteps;
  },
) {
  const { command, result, at } = input;
  const woke = yield* insertRunnerResultSteps(q, {
    runId: input.runId,
    generation: input.generation,
    commandId: command.id,
    payload: input.payload,
    receivedAt: at,
  });
  const drained =
    result.failureReason === "out_of_memory" &&
    (yield* drainRunnerOutOfMemorySteps(q, {
      runnerId: input.runnerId,
      runId: input.runId,
      now: at,
    }));
  if (command.type !== "checks") {
    if (result.agentLimits)
      yield* recordRunnerAgentUsageSteps(q, {
        runnerId: input.runnerId,
        agent: command.profile.agent,
        limits: result.agentLimits,
        observedAt: at,
      });
    yield* recordAgentUsageSteps(q, input.incrementUsage ?? incrementCounter, {
      runId: input.runId,
      generation: input.generation,
      commandId: command.id,
      itemId: command.itemId,
      workspaceId: command.workspaceId,
      repository: command.repository?.id ?? null,
      agent: command.profile.agent,
      model: command.profile.model ?? null,
      identity: result.identity,
      ...(command.account?.route
        ? {
            route: { provider: command.account.route.provider, model: command.account.route.model },
          }
        : {}),
      accountId: command.account?.accountId ?? null,
      observedAt: at,
      review: command.type === "review",
      agentLimits: result.agentLimits,
      ...(result.usage ? { usage: result.usage } : {}),
    });
  }
  const executionId = yield* runExecutionSteps(q, input.runId);
  if (executionId === null) return { woke, drained };
  // Why: The item's own job settles the turn of its agent, because the outcome decides what that job does next.
  if (command.type === "review" && input.settleTurnSteps)
    yield* input.settleTurnSteps(q, {
      ...{ commandId: command.id, runnerId: input.runnerId, profile: command.profile },
      result: command.type === "review" ? withSignedOutAuth(result) : result,
      finishedAt: at,
    });
  const sent = { runId: input.runId, generation: input.generation, commandId: command.id };
  yield* answerExecutionSteps(q, executionId, command.id, runnerAnswer(sent, result), at);
  return { woke: true, drained };
}

export function createRunnerResults(options: {
  store: Db;
  work: RunnerWork;
  now?: () => number;
  incrementUsage?: MetricsRecorder["incrementCounter"];
  settleTurnSteps?: SettleTurnSteps;
}) {
  const { store, work } = options;
  const now = options.now ?? Date.now;
  function* currentSteps(q: Q, runId: string, generation: number, commandId?: string) {
    const { command } = yield* work.currentSteps(q, runId, generation);
    if (commandId !== undefined && command.id !== commandId)
      throw new RunnerWorkFencedError("Runner result belongs to fenced work.");
    return command;
  }
  function* questionTurnSteps(
    q: Q,
    key: { runId: string; generation: number },
    result: RunnerResult,
  ) {
    if (
      result.role !== "implementer" ||
      result.stopReason !== "end_turn" ||
      result.timedOut ||
      result.authRequired ||
      result.interrupted ||
      result.handedOver ||
      result.handoverFailure !== undefined ||
      result.sessionId !== undefined ||
      result.identity !== undefined ||
      result.errorMessage !== undefined ||
      result.failureReason !== undefined
    )
      return false;
    for (const answer of yield* runnerQuestionAnswersAfterSteps(q, key, 0)) {
      const event = yield* storedRunnerEventSteps(q, key, answer.sequence);
      if (event && (yield* work.openEventSteps(q, event)).type === "question") return true;
    }
    return false;
  }
  const api = {
    async submit(input: {
      runnerId: string;
      runId: string;
      generation: number;
      token: string;
      result: RunnerResult;
    }) {
      const result = RunnerResultSchema.parse(input.result);
      let woke = false;
      let drained = false;
      const receipt = await store.transaction(function* (q) {
        yield* lockRunExecutionSteps(q, input.runId);
        const { command } = yield* work.authorizeSteps(q, input);
        if (
          (command.type !== "run" && command.type !== "checks" && command.type !== "review") ||
          result.commandId !== command.id ||
          !(command.type === "checks"
            ? result.account === undefined
            : runnerAccountEchoed(command, result)) ||
          result.role !== (command.type === "review" ? "reviewer" : "implementer") ||
          (command.type === "checks" &&
            (result.candidateSha !== undefined || result.reviewText !== undefined)) ||
          (result.toolReport !== undefined &&
            (command.type !== "checks" ||
              result.toolReport.name !== (command.browser ? "browser" : command.tool?.name))) ||
          (command.type === "run" && result.reviewText !== undefined) ||
          (command.type === "review" && result.candidateSha !== undefined) ||
          (result.candidateSha !== undefined && result.cancelled) ||
          (result.handedOver &&
            (command.type !== "run" || result.cancelled || !result.agentExited)) ||
          (result.handoverFailure !== undefined &&
            (command.type !== "run" || result.handedOver || result.cancelled)) ||
          // Security: A commit counts only when Paws itself published it for this run.
          (command.type === "run" &&
            result.candidateSha !== undefined &&
            result.candidateSha !== command.repository.baseSha &&
            !(yield* runCommitPublishedSteps(
              q,
              input.runId,
              input.generation,
              result.candidateSha,
            ))) ||
          (result.candidateSha !== undefined &&
            !result.agentExited &&
            !(command.type === "run" && (yield* questionTurnSteps(q, input, result))))
        )
          throw new Error("Runner result command binding is invalid.");
        const payload = JSON.stringify(result);
        const existing = yield* runnerResultMatchesSteps(q, input, payload);
        if (existing !== null) {
          if (!existing) throw new Error("Runner result is immutable.");
          return { duplicate: true };
        }
        ({ woke, drained } = yield* recordRunnerResultSteps(q, {
          ...{ runnerId: input.runnerId, runId: input.runId, generation: input.generation },
          ...{ command, result, payload, at: now(), incrementUsage: options.incrementUsage },
          settleTurnSteps: options.settleTurnSteps,
        }));
        return { duplicate: false };
      });
      if (woke) emitJobReady(store);
      if (drained)
        journal(`runner drained reason=out_of_memory runner=${input.runnerId} run=${input.runId}`);
      return receipt;
    },
    async read(runId: string, generation: number, commandId: string): Promise<RunnerResult | null> {
      const payload = await store.run(function* (q) {
        yield* currentSteps(q, runId, generation, commandId);
        return yield* runnerResultForCommandSteps(q, { runId, generation }, commandId);
      });
      return payload === null ? null : RunnerResultSchema.parse(JSON.parse(payload));
    },
    async saved(at: RunnerExecutionResult): Promise<{ runnerId: string; result: RunnerResult }> {
      return store.run(function* (q) {
        const payload = yield* runnerResultForCommandSteps(q, at, at.commandId);
        const assigned = yield* runnerWorkAssignmentSteps(q, at.runId);
        if (payload === null || !assigned) throw new Error("The runner result is missing.");
        const result = RunnerResultSchema.parse(JSON.parse(payload));
        return { runnerId: assigned.runnerId, result };
      });
    },
    events(runId: string, generation: number, after: number) {
      integer.parse(generation);
      z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(after);
      return store.run(function* (q) {
        yield* currentSteps(q, runId, generation);
        const page = [];
        for (const row of yield* runnerEventPageSteps(q, { runId, generation }, after))
          page.push({
            sequence: row.sequence,
            receivedAt: row.receivedAt,
            event: yield* work.openEventSteps(q, row),
          });
        return page;
      });
    },
    answered(runId: string, generation: number, sequence: number): Promise<string | null> {
      integer.parse(generation);
      integer.parse(sequence);
      return store.run(function* (q) {
        yield* currentSteps(q, runId, generation);
        return yield* storedRunnerAnswerSteps(q, { runId, generation }, sequence);
      });
    },
    async answer(
      input: {
        runId: string;
        generation: number;
        sequence: number;
        answer: string | ((q: Q) => Steps<string>);
      },
      db = store,
    ) {
      integer.parse(input.generation);
      integer.parse(input.sequence);

      await db.transaction(function* (q) {
        yield* currentSteps(q, input.runId, input.generation);
        const question = yield* storedRunnerEventSteps(q, input, input.sequence);
        const event = question && (yield* work.openEventSteps(q, question));
        if (!event || !QUESTION_TYPES.includes(event.type))
          throw new Error("Runner question is unavailable.");
        const existing = yield* storedRunnerAnswerSteps(q, input, input.sequence);
        if (existing !== null) {
          if (typeof input.answer === "string" && existing !== input.answer)
            throw new Error("Runner answer is immutable.");
          return;
        }
        const answer = z
          .string()
          .min(1)
          .max(65536)
          .parse(typeof input.answer === "string" ? input.answer : yield* input.answer(q));
        yield* insertRunnerQuestionAnswerSteps(
          q,
          {
            runId: input.runId,
            generation: input.generation,
            sequence: input.sequence,
            answer,
            createdAt: now(),
          },
          event.type === "closeout_policy",
        );
      });
    },
    async answers(input: {
      runnerId: string;
      runId: string;
      generation: number;
      token: string;
      after: number;
    }) {
      await work.authorizeAsync(input);
      z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(input.after);
      return store.run(function* (q) {
        let unanswered: { sequence: number } | undefined;
        for (const row of yield* unansweredRunnerQuestionsSteps(q, input, QUESTION_TYPES))
          if (QUESTION_TYPES.includes((yield* work.openEventSteps(q, row)).type)) {
            unanswered = row;
            break;
          }
        return (yield* runnerQuestionAnswersAfterSteps(q, input, input.after)).filter(
          (answer) => !unanswered || answer.sequence < unanswered.sequence,
        );
      });
    },
    async deliverFollowUp(itemId: string, body: string, key?: string): Promise<boolean> {
      const text = z.string().min(1).max(65536).safeParse(body);
      const stableKey = key === undefined ? undefined : z.string().min(1).max(512).safeParse(key);
      if (!text.success || (stableKey !== undefined && !stableKey.success)) return false;
      return store.transaction(function* (q) {
        // Invariant: A queued native message and its durable runner handoff commit together. A retry can never enqueue it for a later generation after the first commit.
        const queued = stableKey?.success
          ? yield* getSessionMessageByKeySteps(q, stableKey.data, true)
          : null;
        const item = queued ? yield* getWorkItemSteps(q, itemId, true) : null;
        const member = queued
          ? yield* workspaceMemberSteps(q, queued.workspaceId, queued.userId)
          : null;
        if (queued) {
          if (
            !item ||
            queued.itemId !== itemId ||
            queued.sessionId !== item.sessionId ||
            queued.body !== text.data ||
            item.linearIssueId !== null ||
            item.sessionKey !== null
          )
            return false;
          if (queued.state === "delivered") return true;
          if (
            queued.state !== "delivering" ||
            item.state !== "running" ||
            item.cancelRequested ||
            !workspaceMemberUsable(member) ||
            !(yield* pawsWorkInWorkspaceSteps(q, item.id, queued.workspaceId)) ||
            !(yield* followUpAccessibleSteps(q, item.id, queued))
          )
            return false;
        }
        const row = yield* itemRunnerFollowUpTargetSteps(q, itemId, runnerLeaseCutoff(now()));
        if (!row) return false;
        let type: RunnerCommand["type"];
        try {
          type = (yield* currentSteps(q, row.runId, row.generation)).type;
        } catch (caughtError1) {
          journalCaught(caughtError1, "runner-results.deliverFollowUp.current", itemId);
          return false;
        }
        if (type !== "run") return false;
        if (!followUpsSupported(row.version)) return false;
        yield* insertRunnerFollowUpSteps(q, {
          runId: row.runId,
          generation: row.generation,
          body: text.data,
          createdAt: now(),
          ...(stableKey?.success ? { key: stableKey.data } : {}),
        });
        if (queued && item && member) {
          if (
            !(yield* finishSessionMessageSteps(
              q,
              queued.id,
              "delivered",
              null,
              now(),
              queued.updatedAt,
            ))
          )
            throw new Error("Native guidance claim changed before the runner handoff");
          yield* recordSessionActionSteps(q, {
            item,
            workspaceId: queued.workspaceId,
            userId: queued.userId,
            action: "session.message",
            body: personMessageBody(member.name, "sent", queued.body),
            key: `message:${queued.requestKey}`,
            message: true,
            now: now(),
          });
        }
        return true;
      });
    },
    async followUps(input: {
      runnerId: string;
      runId: string;
      generation: number;
      token: string;
      after: number;
    }) {
      await work.authorizeAsync(input);
      z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(input.after);
      return store.run((q) => runnerFollowUpsAfterSteps(q, input, input.after));
    },
    async fetch(request: Request, runnerId: string): Promise<Response | null> {
      const match = /^\/v1\/runs\/([^/]+)\/(result|answers|follow-ups)$/.exec(
        new URL(request.url).pathname,
      );
      if (!match || request.method !== "POST") return null;
      try {
        const authorization = request.headers.get("authorization");
        if (!authorization || !/^Bearer [A-Za-z0-9_-]{43}$/.test(authorization))
          throw new Error("Run grant is required.");
        const input = {
          runnerId,
          runId: id.parse(decodeURIComponent(match[1]!)),
          token: authorization.slice(7),
        };
        const body = await readBoundedJson(request, RUNNER_RESULT_BODY_LIMIT);
        if (match[2] === "result")
          return jsonResponse(await api.submit({ ...input, ...resultInput.parse(body) }));
        if (match[2] === "follow-ups")
          return jsonResponse({
            followUps: await api.followUps({ ...input, ...answerInput.parse(body) }),
          });
        return jsonResponse({
          answers: await api.answers({ ...input, ...answerInput.parse(body) }),
        });
      } catch (error) {
        journalCaught(error, "runner-results.fetch.get", null);
        const status = runnerFailureStatus(error);
        if (status === 409)
          return jsonResponse({ error: "Runner work is fenced.", code: "fenced" }, 409);
        if (status === 503) return jsonResponse({ error: "Paws is busy. Retry the request." }, 503);
        const denied = jsonResponse(
          { error: "Runner result request is denied or invalid.", ...runnerRefusal(error) },
          403,
        );
        return withRejectedFields(denied, error);
      }
    },
  };
  return api;
}

export type RunnerResults = ReturnType<typeof createRunnerResults>;
