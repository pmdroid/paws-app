import { createHash } from "node:crypto";
import { ulid } from "../core";
import { chmodSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Changes } from "bun:sqlite";
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { openDatabase } from "./open";
import { sqliteDb } from "./sqlite";
export { openDatabase } from "./open";
export { sqliteDb, type Q } from "./sqlite";
import {
  RunnerArtifactSchema,
  RunnerActivitySchema,
  RunnerPermissionSchema,
  RunnerCommandSchema,
  RunnerEventSchema,
  RunnerPreviewReviewSchema,
  RunnerTestPermitEventSchema,
  RECALL_LIMITS,
  HostToolArgumentsSchema,
  HostToolNameSchema,
  RunnerRememberOperationsSchema,
  RunnerRepositoryNameSchema,
  RunnerResultSchema,
  type RunnerResult,
  type RunnerCommand,
  withoutJournalTime,
} from "../runner-protocol";
import { ddl } from "./ddl";
import { cleanup, delivery, execution, publication, resultDelivery, termination } from "./schema";

export type WorkCommand = Extract<RunnerCommand, { type: "run" | "review" | "checks" }>;
export type Execution = { id: string; command: WorkCommand; phase: string };
const HandOverSchema = z.strictObject({
  sequence: z.number().int().nonnegative(),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  receiptId: z.string().min(1).max(128).optional(),
});
export type HandOver = z.infer<typeof HandOverSchema>;
const artifact = z.strictObject({
  type: z.literal("artifact"),
  requestId: z.uuid(),
  artifact: RunnerArtifactSchema,
});
const question = z.strictObject({
  type: z.literal("question"),
  previewReview: RunnerPreviewReviewSchema.optional(),
  requestId: z.uuid(),
  question: z.string().min(1).max(16_384),
  context: z.string().min(1).max(16_384).optional(),
  options: z
    .array(
      z.union([
        z.string().max(256),
        z.strictObject({
          label: z.string().min(1).max(256).optional(),
          value: z.string().min(1).max(256),
        }),
      ]),
    )
    .max(16),
});

const policyRequest = z.strictObject({
  type: z.literal("closeout_policy"),
  requestId: z.uuid(),
  offset: z
    .number()
    .int()
    .min(0)
    .max(8 * 1024 * 1024)
    .optional(),
  hash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

const testPermitRequest = RunnerTestPermitEventSchema.extend({ requestId: z.uuid() }).strict();

const ciRerunRequest = z.strictObject({
  type: z.literal("ci_rerun"),
  requestId: z.uuid(),
  reason: z.string().min(1).max(2000),
});

const rememberRequest = z.strictObject({
  type: z.literal("remember"),
  requestId: z.uuid(),
  operations: RunnerRememberOperationsSchema,
});

const recallRequest = z
  .strictObject({
    type: z.literal("recall"),
    requestId: z.uuid(),
    query: z.string().min(1).max(RECALL_LIMITS.query).optional(),
    id: z.string().min(1).max(RECALL_LIMITS.id).optional(),
  })
  .refine((request) => (request.query === undefined) !== (request.id === undefined));

const toolRequest = z.strictObject({
  type: z.literal("tool"),
  requestId: z.uuid(),
  name: HostToolNameSchema,
  arguments: HostToolArgumentsSchema,
});

const repositoryRequest = z.strictObject({
  type: z.literal("repository"),
  requestId: z.uuid(),
  repository: RunnerRepositoryNameSchema,
});

export type RunnerToolRequest = Omit<z.infer<typeof toolRequest>, "type">;
type RunnerRepositoryRequest = Omit<z.infer<typeof repositoryRequest>, "type">;

export function readRunnerToolRequests(
  bytes: Buffer,
  offset: number,
): { requests: RunnerToolRequest[]; repositories: RunnerRepositoryRequest[]; offset: number } {
  const requests: RunnerToolRequest[] = [];
  const repositories: RunnerRepositoryRequest[] = [];
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) break;
    const raw = withoutJournalTime(JSON.parse(bytes.subarray(offset, end).toString("utf8")));
    const tool = toolRequest.safeParse(raw);
    const repository = repositoryRequest.safeParse(raw);
    if (tool.success)
      requests.push({
        requestId: tool.data.requestId,
        name: tool.data.name,
        arguments: tool.data.arguments,
      });
    if (repository.success)
      repositories.push({
        requestId: repository.data.requestId,
        repository: repository.data.repository,
      });
    offset = end + 1;
  }
  return { requests, repositories, offset };
}

export type TerminalExecution = {
  id: string;
  command: { id: string; runId: string; generation: number; itemId: string };
};

const terminationCommand = z.object({
  id: z.string(),
  runId: z.string(),
  generation: z.number(),
  itemId: z.string(),
});
const TERMINAL_PHASES = ["complete", "interrupted"];
const payloadRunId = sql<string>`json_extract(${execution.payload},'$.runId')`;
const payloadGeneration = sql<number>`json_extract(${execution.payload},'$.generation')`;
const ANSWERED_TYPES = [
  "question",
  "artifact",
  "closeout_policy",
  "ci_rerun",
  "test_permit",
  "remember",
  "recall",
  "tool",
] as const;
const awaitsAnswer = inArray(sql`json_extract(${delivery.payload},'$.type')`, [...ANSWERED_TYPES]);
const one = { one: sql`1` };

function rowid(table: SQLiteTable) {
  return sql`${table}.rowid`;
}

function changes(query: { run(): unknown }): number {
  return (query.run() as Changes).changes;
}

export function openExecutionJournal(root: string) {
  if (!isAbsolute(root)) throw new Error("Execution journal root must be absolute");
  const info = statSync(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Execution journal root must be private");
  const path = join(root, "executions.db");
  const db = openDatabase(path);
  chmodSync(path, 0o600);
  ddl(db);
  const orm = drizzle(db);
  const store = sqliteDb(db);
  // Why: Work this runner cannot read cannot go on or be delivered. Paws still hears that it stopped.
  const unreadable = unreadableExecutions();
  orm
    .update(resultDelivery)
    .set({ accepted: 1 })
    .where(inArray(resultDelivery.executionId, unreadable))
    .run();
  // Invariant: Recover a crash between recording Paws's decision and changing the execution phase.
  orm
    .update(execution)
    .set({
      phase: sql`(SELECT CASE WHEN ${resultDelivery.accepted}=1 AND ${resultDelivery.failure}=0 THEN 'complete' ELSE 'interrupted' END FROM ${resultDelivery} WHERE ${resultDelivery.executionId}=${execution.id})`,
    })
    .where(
      and(
        notInArray(execution.phase, TERMINAL_PHASES),
        inArray(
          execution.id,
          orm
            .select({ id: resultDelivery.executionId })
            .from(resultDelivery)
            .where(ne(resultDelivery.accepted, 0)),
        ),
      ),
    )
    .run();
  orm
    .update(execution)
    .set({ phase: "interrupted" })
    .where(and(notInArray(execution.phase, TERMINAL_PHASES), inArray(execution.id, unreadable)))
    .run();
  function unreadableExecutions(): string[] {
    const undelivered = orm
      .select({ id: resultDelivery.executionId, payload: resultDelivery.payload })
      .from(resultDelivery)
      .where(inArray(resultDelivery.accepted, [0, 3]))
      .all();
    const results = undelivered
      .filter(({ payload }) => !RunnerResultSchema.safeParse(JSON.parse(payload)).success)
      .map(({ id }) => id);
    const open = orm
      .select({ id: execution.id, payload: execution.payload })
      .from(execution)
      .where(
        or(
          notInArray(execution.phase, TERMINAL_PHASES),
          inArray(
            execution.id,
            undelivered.map(({ id }) => id),
          ),
        ),
      )
      .all();
    const commands = open
      .filter(({ payload }) => !RunnerCommandSchema.safeParse(JSON.parse(payload)).success)
      .map(({ id }) => id);
    return [...new Set([...results, ...commands])];
  }
  const unterminated = notExists(
    orm.select(one).from(termination).where(eq(termination.commandId, execution.commandId)),
  );
  function parseExecution(row: { id: string; payload: string; phase: string }) {
    const command = RunnerCommandSchema.parse(JSON.parse(row.payload));
    if (command.type !== "run" && command.type !== "review" && command.type !== "checks")
      throw new Error("Invalid persisted work command");
    return { id: row.id, command, phase: row.phase } satisfies Execution;
  }
  const executionColumns = { id: execution.id, payload: execution.payload, phase: execution.phase };
  function readExecution(id: string): Execution | undefined {
    const row = orm.select(executionColumns).from(execution).where(eq(execution.id, id)).get();
    return row ? parseExecution(row) : undefined;
  }
  function executions(active: boolean): Execution[] {
    return orm
      .select(executionColumns)
      .from(execution)
      .where(
        active
          ? notInArray(execution.phase, TERMINAL_PHASES)
          : inArray(execution.phase, TERMINAL_PHASES),
      )
      .orderBy(rowid(execution))
      .all()
      .map(parseExecution);
  }
  function storedPublication(id: string) {
    const row = orm
      .select({
        payload: publication.payload,
        publishedSha: publication.publishedSha,
        refused: publication.refused,
        handOver: publication.handOver,
      })
      .from(publication)
      .where(eq(publication.executionId, id))
      .get();
    return (
      row && {
        result: RunnerResultSchema.parse(JSON.parse(row.payload)),
        ...(row.publishedSha === null ? {} : { publishedSha: row.publishedSha }),
        ...(row.refused === null ? {} : { refused: row.refused }),
        ...(row.handOver === null
          ? {}
          : { handOver: HandOverSchema.parse(JSON.parse(row.handOver)) }),
      }
    );
  }
  function unsentPayload(id: string, sequence: number) {
    return orm
      .select({ payload: delivery.payload })
      .from(delivery)
      .where(
        and(eq(delivery.executionId, id), eq(delivery.sequence, sequence), eq(delivery.sent, 0)),
      )
      .get();
  }
  function replaceUnsent(id: string, sequence: number, payload: string) {
    orm
      .update(delivery)
      .set({ payload })
      .where(
        and(eq(delivery.executionId, id), eq(delivery.sequence, sequence), eq(delivery.sent, 0)),
      )
      .run();
  }
  return {
    executions,
    execution: readExecution,
    publication: storedPublication,
    unconfirmedTerminations(): TerminalExecution[] {
      return orm
        .select(executionColumns)
        .from(execution)
        .where(and(inArray(execution.phase, TERMINAL_PHASES), unterminated))
        .orderBy(rowid(execution))
        .all()
        .map((row) => ({
          id: row.id,
          command: terminationCommand.parse(JSON.parse(row.payload)),
        }));
    },
    terminationPending(runId: string, generation: number) {
      return (
        orm
          .select(one)
          .from(execution)
          .where(and(eq(payloadRunId, runId), eq(payloadGeneration, generation), unterminated))
          .limit(1)
          .get() !== undefined
      );
    },
    confirmTermination(command: { id: string; runId: string; generation: number }) {
      orm
        .insert(termination)
        .values({ commandId: command.id, runId: command.runId, generation: command.generation })
        .onConflictDoNothing()
        .run();
    },
    cleanupStarted(id: string, at: number) {
      orm.insert(cleanup).values({ executionId: id, startedAt: at }).onConflictDoNothing().run();
    },
    cleanupFailed(id: string, failure: string, at: number) {
      return orm
        .insert(cleanup)
        .values({
          executionId: id,
          startedAt: at,
          failures: 1,
          failure: failure.slice(0, 1024),
          failedAt: at,
        })
        .onConflictDoUpdate({
          target: cleanup.executionId,
          set: {
            failures: sql`${cleanup.failures}+1`,
            failure: sql`excluded.failure`,
            failedAt: sql`excluded.failed_at`,
          },
        })
        .returning({ failures: cleanup.failures })
        .get().failures;
    },
    cleanupDone(id: string) {
      return (
        orm
          .delete(cleanup)
          .where(eq(cleanup.executionId, id))
          .returning({ failures: cleanup.failures })
          .get()?.failures ?? 0
      );
    },
    cleanups() {
      return orm
        .select({
          executionId: cleanup.executionId,
          phase: execution.phase,
          since: cleanup.startedAt,
          failures: cleanup.failures,
          failure: cleanup.failure,
          failedAt: cleanup.failedAt,
          runId: payloadRunId,
          generation: payloadGeneration,
          commandId: execution.commandId,
        })
        .from(cleanup)
        .innerJoin(execution, eq(execution.id, cleanup.executionId))
        .orderBy(rowid(cleanup))
        .all();
    },
    pendingTerminations() {
      return orm
        .select({
          runId: termination.runId,
          generation: termination.generation,
          commandId: termination.commandId,
        })
        .from(termination)
        .where(eq(termination.reported, 0))
        .orderBy(rowid(termination))
        .limit(64)
        .all();
    },
    terminationReported(entry: { runId: string; generation: number; commandId: string }) {
      orm
        .update(termination)
        .set({ reported: 1 })
        .where(
          and(
            eq(termination.commandId, entry.commandId),
            eq(termination.runId, entry.runId),
            eq(termination.generation, entry.generation),
          ),
        )
        .run();
    },
    transcriptSealed(id: string) {
      return Boolean(
        orm
          .select({ sealed: execution.transcriptSealed })
          .from(execution)
          .where(eq(execution.id, id))
          .get()?.sealed,
      );
    },
    sealTranscript(id: string) {
      orm.update(execution).set({ transcriptSealed: 1 }).where(eq(execution.id, id)).run();
    },
    resultRejected(id: string) {
      orm
        .update(resultDelivery)
        .set({ accepted: 2 })
        .where(eq(resultDelivery.executionId, id))
        .run();
    },
    resultUndeliverable(id: string, reason: string) {
      orm
        .update(resultDelivery)
        .set({ accepted: 3, refused: reason.slice(0, 4096) })
        .where(and(eq(resultDelivery.executionId, id), eq(resultDelivery.accepted, 0)))
        .run();
    },
    undeliverableResults() {
      return orm
        .select({
          id: resultDelivery.executionId,
          runId: payloadRunId,
          generation: payloadGeneration,
          reason: sql<string>`${resultDelivery.refused}`,
          payload: resultDelivery.payload,
        })
        .from(resultDelivery)
        .innerJoin(execution, eq(execution.id, resultDelivery.executionId))
        .where(eq(resultDelivery.accepted, 3))
        .orderBy(rowid(resultDelivery))
        .all()
        .map(({ payload, ...row }) => ({
          ...row,
          result: RunnerResultSchema.parse(JSON.parse(payload)),
        }));
    },
    saveResult(id: string, result: RunnerResult, failure = false) {
      orm
        .insert(resultDelivery)
        .values({
          executionId: id,
          payload: JSON.stringify(RunnerResultSchema.parse(result)),
          failure: Number(failure),
        })
        .onConflictDoNothing()
        .run();
    },
    async beginPublication(id: string, result: RunnerResult) {
      await store.transaction(function* beginPublicationSteps(q) {
        yield* q.exec(
          orm
            .insert(publication)
            .values({
              executionId: id,
              payload: JSON.stringify(RunnerResultSchema.parse(result)),
            })
            .onConflictDoNothing(),
        );
        yield* q.exec(
          orm
            .update(execution)
            .set({ phase: "publishing" })
            .where(and(eq(execution.id, id), notInArray(execution.phase, TERMINAL_PHASES))),
        );
      });
      return storedPublication(id)!;
    },
    // Why: A restarted runner asks again for this receipt's answer, so the commits go once.
    handedOver(id: string, handOver: HandOver) {
      orm
        .update(publication)
        .set({ handOver: JSON.stringify(HandOverSchema.parse(handOver)) })
        .where(and(eq(publication.executionId, id), isNull(publication.refused)))
        .run();
    },
    published(id: string, sha: string) {
      if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Runner published commit is invalid");
      orm
        .update(publication)
        .set({ publishedSha: sha })
        .where(and(eq(publication.executionId, id), isNull(publication.refused)))
        .run();
    },
    refusePublication(id: string, reason: string) {
      orm
        .update(publication)
        .set({ refused: reason.slice(0, 4096) })
        .where(and(eq(publication.executionId, id), isNull(publication.refused)))
        .run();
    },
    pendingResults() {
      return orm
        .select({
          id: resultDelivery.executionId,
          runId: payloadRunId,
          generation: payloadGeneration,
        })
        .from(resultDelivery)
        .innerJoin(execution, eq(execution.id, resultDelivery.executionId))
        .where(eq(resultDelivery.accepted, 0))
        .orderBy(rowid(resultDelivery))
        .all();
    },
    pendingResult(id: string) {
      const row = orm
        .select({ payload: resultDelivery.payload, failure: resultDelivery.failure })
        .from(resultDelivery)
        .where(and(eq(resultDelivery.executionId, id), eq(resultDelivery.accepted, 0)))
        .get();
      return (
        row && {
          result: RunnerResultSchema.parse(JSON.parse(row.payload)),
          failure: Boolean(row.failure),
        }
      );
    },
    resultPending(id: string) {
      return Boolean(
        orm
          .select(one)
          .from(resultDelivery)
          .where(and(eq(resultDelivery.executionId, id), eq(resultDelivery.accepted, 0)))
          .get(),
      );
    },
    resultAccepted(id: string) {
      orm
        .update(resultDelivery)
        .set({ accepted: 1 })
        .where(eq(resultDelivery.executionId, id))
        .run();
    },
    hasResult(id: string) {
      return Boolean(
        orm.select(one).from(resultDelivery).where(eq(resultDelivery.executionId, id)).get(),
      );
    },
    waiting(id: string) {
      return Boolean(
        orm
          .select(one)
          .from(delivery)
          .innerJoin(execution, eq(execution.id, delivery.executionId))
          .where(
            and(eq(execution.id, id), gt(delivery.sequence, execution.answerCursor), awaitsAnswer),
          )
          .limit(1)
          .get(),
      );
    },
    admit(command: WorkCommand, now: number): Execution | null {
      const parsed = RunnerCommandSchema.parse(command);
      if (parsed.type !== "run" && parsed.type !== "review" && parsed.type !== "checks")
        throw new Error("Work command is required");
      if (
        orm
          .select(one)
          .from(termination)
          .where(
            and(
              eq(termination.runId, command.runId),
              eq(termination.generation, command.generation),
            ),
          )
          .limit(1)
          .get()
      )
        return null;
      const existing = orm
        .select({ payload: execution.payload })
        .from(execution)
        .where(eq(execution.commandId, command.id))
        .get();
      if (existing) {
        if (existing.payload !== JSON.stringify(parsed))
          throw new Error("Persisted command changed");
        return null;
      }
      const id = ulid(now);
      orm
        .insert(execution)
        .values({ id, commandId: command.id, payload: JSON.stringify(parsed), phase: "preparing" })
        .run();
      return { id, command: parsed, phase: "preparing" };
    },
    phase(id: string, phase: "running" | "publishing" | "cleaning" | "complete" | "interrupted") {
      return (
        changes(
          orm
            .update(execution)
            .set({ phase })
            .where(and(eq(execution.id, id), notInArray(execution.phase, TERMINAL_PHASES))),
        ) === 1
      );
    },
    async ingest(id: string, bytes: Buffer, readCloseoutOutput?: () => Buffer | undefined) {
      if (bytes.length > 16_777_216) throw new Error("Runner event journal exceeds size limit");
      await store.transaction(function* ingestSteps(q) {
        const row = yield* q.one(
          orm
            .select({
              consumed: execution.consumed,
              prefixHash: execution.prefixHash,
              phase: execution.phase,
            })
            .from(execution)
            .where(eq(execution.id, id)),
        );
        if (!row) throw new Error("Unknown execution journal");
        const terminal = row.phase === "complete" || row.phase === "interrupted";
        if (terminal && (bytes.length < row.consumed || bytes.indexOf(10, row.consumed) !== -1))
          throw new Error("Execution journal is terminal");
        if (
          bytes.length < row.consumed ||
          (row.consumed > 0 &&
            createHash("sha256").update(bytes.subarray(0, row.consumed)).digest("hex") !==
              row.prefixHash)
        )
          throw new Error("Runner event journal was rewritten");
        // Invariant: Result replay still validates the consumed prefix of a terminal execution.
        if (terminal) return;
        let offset = row.consumed;
        let sequence = (yield* q.one(
          orm
            .select({ sequence: sql<number>`COALESCE(MAX(${delivery.sequence}),0)` })
            .from(delivery)
            .where(eq(delivery.executionId, id)),
        ))!.sequence;
        let message = "";
        function* append(
          event: z.infer<typeof RunnerEventSchema>,
          requestId: string | null = null,
        ) {
          yield* q.exec(
            orm.insert(delivery).values({
              executionId: id,
              sequence: ++sequence,
              payload: JSON.stringify(RunnerEventSchema.parse(event)),
              requestId,
            }),
          );
        }
        function* flushMessage() {
          if (!message) return;
          yield* append({
            type: "activity",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: message },
            },
          });
          message = "";
        }
        let closeoutOutput: { bytes: Buffer; sha256: string } | null | undefined;
        while (offset < bytes.length) {
          const end = bytes.indexOf(10, offset);
          if (end < 0) break;
          if (end - offset > 262_144) throw new Error("Runner journal record exceeds limit");
          const raw = withoutJournalTime(JSON.parse(bytes.subarray(offset, end).toString("utf8")));
          let event: z.infer<typeof RunnerEventSchema> | undefined;
          let requestId: string | null = null;
          const asked = question.safeParse(raw);
          const artifactRequest = artifact.safeParse(raw);
          const policy = policyRequest.safeParse(raw);
          const testPermit = testPermitRequest.safeParse(raw);
          const ciRerun = ciRerunRequest.safeParse(raw);
          const remember = rememberRequest.safeParse(raw);
          const recall = recallRequest.safeParse(raw);
          const tool = toolRequest.safeParse(raw);
          if (raw && typeof raw === "object" && "type" in raw && raw.type === "closeout_output") {
            if (closeoutOutput === undefined) {
              const snapshot = readCloseoutOutput?.();
              closeoutOutput = snapshot
                ? { bytes: snapshot, sha256: createHash("sha256").update(snapshot).digest("hex") }
                : null;
            }
            if (closeoutOutput && "sha256" in raw && raw.sha256 === closeoutOutput.sha256) {
              const parsed = RunnerEventSchema.parse(JSON.parse(closeoutOutput.bytes.toString()));
              if (parsed.type !== "closeout" || parsed.progress.type !== "output")
                throw new Error("Invalid runner Closeout output");
              event = parsed;
            }
          } else if (tool.success) {
            event = { type: "tool", name: tool.data.name, arguments: tool.data.arguments };
            requestId = tool.data.requestId;
          } else if (recall.success) {
            event =
              recall.data.id !== undefined
                ? { type: "recall", id: recall.data.id }
                : { type: "recall", query: recall.data.query! };
            requestId = recall.data.requestId;
          } else if (remember.success) {
            event = { type: "remember", operations: remember.data.operations };
            requestId = remember.data.requestId;
          } else if (testPermit.success) {
            const { requestId: association, ...request } = testPermit.data;
            event = request;
            requestId = association;
          } else if (ciRerun.success) {
            event = { type: "ci_rerun", reason: ciRerun.data.reason };
            requestId = ciRerun.data.requestId;
          } else if (policy.success) {
            event = {
              type: "closeout_policy",
              ...(policy.data.offset === undefined ? {} : { offset: policy.data.offset }),
              ...(policy.data.hash === undefined ? {} : { hash: policy.data.hash }),
            };
            requestId = policy.data.requestId;
          } else if (artifactRequest.success) {
            if (artifactRequest.data.requestId !== artifactRequest.data.artifact.id)
              throw new Error("Artifact request binding changed");
            event = { type: "artifact", artifact: artifactRequest.data.artifact };
            requestId = artifactRequest.data.requestId;
          } else if (asked.success) {
            event = {
              type: "question",
              text: asked.data.question,
              ...(asked.data.previewReview ? { previewReview: asked.data.previewReview } : {}),
              ...(asked.data.context === undefined ? {} : { context: asked.data.context }),
              options: asked.data.options,
            };
            requestId = asked.data.requestId;
          } else {
            if (raw && typeof raw === "object" && "type" in raw && raw.type === "plan") {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "plan")
                throw new Error("Invalid runner plan");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              raw.type === "pull_request"
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "pull_request")
                throw new Error("Invalid runner pull request");
              event = parsed.data;
            } else if (raw && typeof raw === "object" && "type" in raw && raw.type === "closeout") {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "closeout")
                throw new Error("Invalid runner Closeout progress");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              raw.type === "hook_failed"
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "hook_failed")
                throw new Error("Invalid runner hook failure");
              event = parsed.data;
            } else if (raw && typeof raw === "object" && "type" in raw && raw.type === "reply") {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "reply")
                throw new Error("Invalid runner reply");
              event = parsed.data;
            } else if (raw && typeof raw === "object" && "type" in raw && raw.type === "preview") {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "preview")
                throw new Error("Invalid runner preview");
              event = parsed.data;
            } else if (raw && typeof raw === "object" && "type" in raw && raw.type === "progress") {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "progress")
                throw new Error("Invalid runner progress");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              raw.type === "session_restore"
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "session_restore")
                throw new Error("Invalid runner session restore");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              (raw.type === "handover" || raw.type === "handover_interrupted")
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (
                !parsed.success ||
                (parsed.data.type !== "handover" && parsed.data.type !== "handover_interrupted")
              )
                throw new Error("Invalid runner handover");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              (raw.type === "agent_wait_started" || raw.type === "agent_wait_ended")
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (
                !parsed.success ||
                (parsed.data.type !== "agent_wait_started" &&
                  parsed.data.type !== "agent_wait_ended")
              )
                throw new Error("Invalid runner agent wait");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              raw.type === "checkpoint"
            ) {
              const parsed = RunnerEventSchema.safeParse(raw);
              if (!parsed.success || parsed.data.type !== "checkpoint" || parsed.data.dropped)
                throw new Error("Invalid runner checkpoint");
              event = parsed.data;
            } else if (
              raw &&
              typeof raw === "object" &&
              "type" in raw &&
              (ANSWERED_TYPES as readonly string[]).includes(String(raw.type))
            )
              throw new Error("Invalid runner question");
            const permission = z
              .object({
                type: z.literal("acp"),
                event: z.object({ type: z.literal("permission") }).loose(),
              })
              .safeParse(raw);
            if (permission.success) {
              const { type: _type, ...decision } = permission.data.event;
              const parsed = RunnerPermissionSchema.safeParse(decision);
              if (parsed.success) event = { type: "permission", permission: parsed.data };
            }
            const acp = z
              .object({
                type: z.literal("acp"),
                event: z.object({
                  type: z.literal("session_update"),
                  update: z.record(z.string(), z.unknown()),
                }),
              })
              .safeParse(raw);
            if (acp.success) {
              const input = acp.data.event.update;
              if (Array.isArray(input.content))
                input.content = input.content.filter(
                  (part) =>
                    z
                      .object({
                        type: z.literal("content"),
                        content: z.object({ type: z.literal("text") }),
                      })
                      .safeParse(part).success,
                );
              const update = RunnerActivitySchema.safeParse(input);
              if (update.success) {
                if (update.data.sessionUpdate === "agent_message_chunk") {
                  let text = update.data.content.text;
                  while (text.length) {
                    const count = Math.min(65_536 - message.length, text.length);
                    message += text.slice(0, count);
                    text = text.slice(count);
                    if (message.length === 65_536) yield* flushMessage();
                  }
                } else event = { type: "activity", update: update.data };
              }
            }
          }
          if (event) {
            yield* flushMessage();
            yield* append(event, requestId);
          }
          offset = end + 1;
        }
        yield* flushMessage();
        yield* q.exec(
          orm
            .update(execution)
            .set({
              consumed: offset,
              prefixHash: createHash("sha256").update(bytes.subarray(0, offset)).digest("hex"),
            })
            .where(eq(execution.id, id)),
        );
      });
    },
    preparation(
      id: string,
      event: Extract<z.infer<typeof RunnerEventSchema>, { type: "preparation" }>,
    ) {
      const sequence =
        orm
          .select({ last: sql<number>`COALESCE(MAX(${delivery.sequence}),0)` })
          .from(delivery)
          .where(eq(delivery.executionId, id))
          .get()!.last + 1;
      orm
        .insert(delivery)
        .values({
          executionId: id,
          sequence,
          payload: JSON.stringify(RunnerEventSchema.parse(event)),
        })
        .run();
    },
    pending(id: string) {
      return orm
        .select({ sequence: delivery.sequence, payload: delivery.payload })
        .from(delivery)
        .where(and(eq(delivery.executionId, id), eq(delivery.sent, 0)))
        .orderBy(delivery.sequence)
        .all()
        .map((row) => ({
          sequence: row.sequence,
          event: RunnerEventSchema.parse(JSON.parse(row.payload)),
        }));
    },
    transcriptCursor(id: string) {
      const row = orm
        .select({ offset: execution.transcriptOffset, consumed: execution.consumed })
        .from(execution)
        .where(eq(execution.id, id))
        .get();
      if (!row) throw new Error("Runner transcript execution is missing");
      return row;
    },
    transcriptUploaded(id: string, previous: number, offset: number) {
      if (!Number.isSafeInteger(offset) || offset <= previous)
        throw new Error("Runner transcript offset is invalid");
      const changed = changes(
        orm
          .update(execution)
          .set({ transcriptOffset: offset })
          .where(
            and(
              eq(execution.id, id),
              eq(execution.transcriptOffset, previous),
              gte(execution.consumed, offset),
            ),
          ),
      );
      if (changed !== 1) throw new Error("Runner transcript offset changed");
    },
    sessionCursor(id: string) {
      const row = orm
        .select({ offset: execution.sessionOffset, state: execution.sessionState })
        .from(execution)
        .where(eq(execution.id, id))
        .get();
      if (!row) throw new Error("Runner session execution is missing");
      return row;
    },
    sessionUploaded(id: string, previous: number, offset: number) {
      if (!Number.isSafeInteger(offset) || offset <= previous)
        throw new Error("Runner session offset is invalid");
      const changed = changes(
        orm
          .update(execution)
          .set({ sessionOffset: offset })
          .where(
            and(
              eq(execution.id, id),
              eq(execution.sessionOffset, previous),
              eq(execution.sessionState, ""),
            ),
          ),
      );
      if (changed !== 1) throw new Error("Runner session offset changed");
    },
    sessionDone(id: string, state: "sealed" | "skipped") {
      orm
        .update(execution)
        .set({ sessionState: state })
        .where(and(eq(execution.id, id), eq(execution.sessionState, "")))
        .run();
    },
    dropArtifact(id: string, sequence: number, reason: string) {
      const row = unsentPayload(id, sequence);
      const event = row && RunnerEventSchema.parse(JSON.parse(row.payload));
      if (!event || event.type !== "artifact")
        throw new Error("Dropped artifact does not match an unsent artifact");
      const dropped = RunnerEventSchema.parse({ ...event, dropped: reason.slice(0, 1024) });
      replaceUnsent(id, sequence, JSON.stringify(dropped));
      return dropped;
    },
    dropCheckpoint(id: string, sequence: number, reason: string) {
      const row = unsentPayload(id, sequence);
      const event = row && RunnerEventSchema.parse(JSON.parse(row.payload));
      if (!event || event.type !== "checkpoint")
        throw new Error("Dropped checkpoint does not match an unsent checkpoint");
      const dropped = RunnerEventSchema.parse({ ...event, dropped: reason.slice(0, 1024) });
      replaceUnsent(id, sequence, JSON.stringify(dropped));
      return dropped;
    },
    sent(id: string, sequence: number) {
      orm
        .update(delivery)
        .set({ sent: 1 })
        .where(and(eq(delivery.executionId, id), eq(delivery.sequence, sequence)))
        .run();
    },
    answerCursor(id: string) {
      return orm
        .select({ cursor: execution.answerCursor })
        .from(execution)
        .where(eq(execution.id, id))
        .get()!.cursor;
    },
    requestId(id: string, sequence: number) {
      return (
        orm
          .select({ requestId: delivery.requestId })
          .from(delivery)
          .where(and(eq(delivery.executionId, id), eq(delivery.sequence, sequence)))
          .get()?.requestId ?? null
      );
    },
    answered(id: string, sequence: number) {
      const row = orm
        .select({ payload: delivery.payload, sent: delivery.sent })
        .from(delivery)
        .where(and(eq(delivery.executionId, id), eq(delivery.sequence, sequence)))
        .get();
      if (
        !row ||
        row.sent !== 1 ||
        !(ANSWERED_TYPES as readonly string[]).includes(
          RunnerEventSchema.parse(JSON.parse(row.payload)).type,
        )
      )
        throw new Error("Answer does not match a delivered question or artifact");
      const earlier = orm
        .select({ sequence: delivery.sequence })
        .from(delivery)
        .innerJoin(execution, eq(execution.id, delivery.executionId))
        .where(
          and(
            eq(delivery.executionId, id),
            gt(delivery.sequence, execution.answerCursor),
            lt(delivery.sequence, sequence),
            awaitsAnswer,
          ),
        )
        .limit(1)
        .get();
      if (earlier) throw new Error("Answer would skip an earlier question or artifact");
      orm
        .update(execution)
        .set({ answerCursor: sequence })
        .where(and(eq(execution.id, id), lt(execution.answerCursor, sequence)))
        .run();
    },
    close() {
      db.close();
    },
  };
}
