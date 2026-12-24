import { z } from "zod";
import {
  PullRequestLabelsSchema,
  RUNNER_HANDOVER_FAILURES,
  RunnerRepositoryNameSchema,
} from "./commands";
import { RunnerArtifactSchema } from "./artifacts";
import { RunnerActivitySchema, RunnerPermissionSchema } from "./activity";
import { RunnerPreviewEventSchema } from "./preview";
import { GITHUB_READ_FAILURES } from "./github-read";
import { HostToolArgumentsSchema, HostToolNameSchema } from "./host-tools";

export const RunnerPlanStepSchema = z.object({
  content: z
    .string()
    .min(1)
    .max(200)
    .refine(
      (content) =>
        content.trim() === content &&
        [...content].every((character) => {
          const code = character.charCodeAt(0);
          return code >= 32 && code !== 127;
        }),
    ),
  status: z.enum(["pending", "inProgress", "completed", "canceled"]),
});

export const REMEMBER_LIMITS = { operations: 5, content: 400 } as const;

export const RunnerRememberOperationSchema = z
  .object({
    action: z.enum(["add", "patch", "remove"]),
    kind: z.enum(["fact", "open_question"]),
    content: z.string().min(1).max(REMEMBER_LIMITS.content).optional(),
    old_text: z.string().min(1).max(4000).optional(),
  })
  .refine((operation) => operation.action === "remove" || operation.content !== undefined, {
    message: "content is required for add and patch",
    path: ["content"],
  })
  .refine((operation) => operation.action === "add" || operation.old_text !== undefined, {
    message: "old_text is required for patch and remove",
    path: ["old_text"],
  });

export const RunnerRememberOperationsSchema = z
  .array(RunnerRememberOperationSchema)
  .min(1)
  .max(REMEMBER_LIMITS.operations);

export type RunnerRememberOperation = z.infer<typeof RunnerRememberOperationSchema>;

export function parseRememberOperations(
  value: unknown,
): { ok: true; operations: RunnerRememberOperation[] } | { ok: false; error: string } {
  const parsed = RunnerRememberOperationsSchema.safeParse(value);
  if (parsed.success) return { ok: true, operations: parsed.data };
  const issues = parsed.error.issues.map(
    (issue) => `${["operations", ...issue.path].join(".")}: ${issue.message}`,
  );
  return { ok: false, error: `Not saved: ${issues.join("; ")}` };
}

export const RECALL_LIMITS = { query: 200, id: 200 } as const;

const recallFields = {
  query: z.string().min(1).max(RECALL_LIMITS.query).optional(),
  id: z.string().min(1).max(RECALL_LIMITS.id).optional(),
};

const oneRecallTarget = [
  (request: { query?: string; id?: string }) =>
    (request.query === undefined) !== (request.id === undefined),
  { message: "pass exactly one of query or id" },
] as const;

const RunnerRecallRequestSchema = z.strictObject(recallFields).refine(...oneRecallTarget);

export type RunnerRecallRequest = { query: string } | { id: string };

export function parseRecallRequest(
  value: unknown,
): { ok: true; request: RunnerRecallRequest } | { ok: false; error: string } {
  const parsed = RunnerRecallRequestSchema.safeParse(value);
  if (!parsed.success)
    return {
      ok: false,
      error: `Not recalled: ${parsed.error.issues
        .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
        .join("; ")}`,
    };
  return {
    ok: true,
    request: parsed.data.id !== undefined ? { id: parsed.data.id } : { query: parsed.data.query! },
  };
}

const closeoutText = z.string().max(256);
export const CLOSEOUT_LIVE_OUTPUT_MAX_BYTES = 1024 * 1024;
const closeoutHead = z.string().regex(/^([a-f0-9]{40}|)$/);
const closeoutAttempt = {
  head: closeoutHead,
  id: closeoutText.min(1),
  kind: closeoutText,
  command: z.string().max(4096),
  attempt: z.number().int().min(1).max(1000),
  maxAttempts: z.number().int().min(0).max(1000).nullable(),
};

const closeoutTestText = z.string().max(1_000);

const closeoutFailedTests = z.object({
  total: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  shown: z
    .array(
      z.object({
        file: closeoutTestText.optional(),
        name: closeoutTestText.optional(),
        message: z.string().max(4_000),
        kind: z.enum(["failed", "error", "skipped-crash"]),
      }),
    )
    .max(200),
});

const closeoutTestSelection = z.object({
  mode: z.enum(["full", "selected"]),
  reasons: z.array(closeoutTestText).max(200),
  selected: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  files: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  total: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  base: closeoutHead,
  head: closeoutHead.optional(),
  selectedBy: z.enum(["graph", "direct"]).optional(),
});

export const RunnerTestPermitEventSchema = z.object({
  type: z.literal("test_permit"),
  checkId: closeoutText.min(1),
  cpus: z.number().positive().max(512),
  memory_gb: z.number().positive().max(4096),
});

export const RunnerTestPermitAnswerSchema = z.discriminatedUnion("granted", [
  z.object({ granted: z.literal(true) }),
  z.object({
    granted: z.literal(false),
    holder: z.string().nullable(),
    retryAfterMs: z.number().int().min(5000).max(30000),
  }),
]);

export function testLaneWaitReason(
  runner: string,
  oversize: { cpus: number; memoryGb: number } | null = null,
  holder?: string | null,
): string {
  const reason = `Closeout is waiting for the test lane on ${runner}`;
  if (holder) return `${reason}, held by ${holder}.`;
  if (!oversize) return `${reason}.`;
  return `${reason}. This test check needs more than the runner's test capacity of ${oversize.cpus} CPUs and ${oversize.memoryGb} GB, so it runs alone once the lane is empty.`;
}

export const RunnerCloseoutProgressSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("report"),
    head: closeoutHead,
    maxAttempts: z.number().int().min(0).max(1000).nullable(),
    checks: z
      .array(
        z.object({
          id: closeoutText.min(1),
          kind: closeoutText,
          command: z.string().max(4096),
          status: closeoutText,
          failedAttempts: z.number().int().min(0).max(1000),
        }),
      )
      .max(64),
    blocked: z.string().max(16384).nullable(),
  }),
  z.object({ type: z.literal("started"), ...closeoutAttempt }),
  z.object({
    type: z.literal("output"),
    ...closeoutAttempt,
    tail: z.string().refine((tail) => Buffer.byteLength(tail) <= CLOSEOUT_LIVE_OUTPUT_MAX_BYTES),
    bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  z.object({
    type: z.literal("finished"),
    ...closeoutAttempt,
    state: z.enum(["passed", "failed", "exhausted", "cancelled"]),
    exitCode: z.number().int().nullable(),
    timedOut: z.boolean(),
    durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    stdout: z.string().max(16_000),
    stderr: z.string().max(16_000),
    truncated: z.boolean(),
    base: closeoutHead.optional(),
    policyDigest: z.string().max(128).optional(),
    clean: z.boolean().optional(),
    failedTests: closeoutFailedTests.optional(),
    testSelection: closeoutTestSelection.optional(),
    testPermit: z.literal(true).optional(),
  }),
]);

const agentWaitToolCall = {
  kind: z.string().max(64).optional(),
  title: z.string().max(256).optional(),
};

export function withoutJournalTime<T>(value: T): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  if (!("t" in value) || typeof value.t !== "string") return value;
  const { t: _t, ...rest } = value;
  return rest as T;
}

export const RUNNER_QUESTION_EVENT_TYPES: readonly string[] = [
  "question",
  "artifact",
  "closeout_policy",
  "ci_rerun",
  "test_permit",
  "remember",
  "recall",
  "tool",
];

export const RUNNER_WAKE_EVENT_TYPES: readonly string[] = [
  ...RUNNER_QUESTION_EVENT_TYPES,
  "checkpoint",
];

export const RunnerEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("artifact"),
    artifact: RunnerArtifactSchema,
    /** Set by the runner when Paws refused the upload; the bytes were not sent. */
    dropped: z.string().min(1).max(1024).optional(),
  }),
  z.object({
    type: z.literal("progress"),
    text: z.string().min(1).max(500),
    /** Set by the runner itself, so Paws posts it even inside the update interval. */
    notice: z.literal(true).optional(),
  }),
  z.object({ type: z.literal("reply"), text: z.string().min(1).max(4000) }),
  z.object({ type: z.literal("activity"), update: RunnerActivitySchema }),
  /** Whether the runner continued a moved run's saved session, and why not. */
  z.object({
    type: z.literal("session_restore"),
    restored: z.boolean(),
    reason: z.enum(["download", "integrity", "unpack", "load", "storage"]).optional(),
  }),
  /**
   * A handover Paws asked for: the runner handed the session over (the WIP commit and session are
   * published and the result follows), found no safe point in time (`timeout`, the session keeps
   * running), or failed after it stopped the agent (the run stays on this runner).
   */
  z.object({
    type: z.literal("handover"),
    handedOver: z.boolean(),
    reason: z.enum(["timeout", ...RUNNER_HANDOVER_FAILURES]).optional(),
  }),
  /** The runner stopped the agent at a safe point and is making the WIP commit and snapshot. */
  z.object({ type: z.literal("handover_interrupted") }),
  z.object({ type: z.literal("agent_wait_started"), ...agentWaitToolCall }),
  z.object({
    type: z.literal("agent_wait_ended"),
    ...agentWaitToolCall,
    waitedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  }),
  /**
   * A WIP commit of the running worktree, published to the item's branch: before a stop Paws
   * asked for (`stop`), or on the runner's own interval (`interval`). A stop with no `sha` found
   * nothing new to save. `dropped` is set by the runner when it could not save or publish the commit.
   */
  z.object({
    type: z.literal("checkpoint"),
    reason: z.enum(["stop", "interval"]),
    sha: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    dropped: z.string().min(1).max(1024).optional(),
  }),
  z.object({
    type: z.literal("hook_failed"),
    hookId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    hookEvent: z.enum(["after_edit", "before_shell", "before_tool", "stop", "session_start"]),
    command: z.string().min(1).max(512),
    reason: z.string().min(1).max(1024),
  }),
  /** The turn's read-only GitHub token did not reach the agent; sent once per run and reason. */
  z.object({ type: z.literal("github_read_failed"), reason: z.enum(GITHUB_READ_FAILURES) }),
  z.object({ type: z.literal("permission"), permission: RunnerPermissionSchema }),
  z.object({
    type: z.literal("plan"),
    steps: z.array(RunnerPlanStepSchema).min(1).max(16),
  }),
  z.object({
    type: z.literal("question"),
    text: z.string().min(1).max(16384),
    context: z.string().min(1).max(16384).optional(),
    options: z
      .array(
        z.union([
          z.string().max(256),
          z.object({
            label: z.string().min(1).max(256).optional(),
            value: z.string().min(1).max(256),
          }),
        ]),
      )
      .max(16),
  }),
  z.object({
    type: z.literal("pull_request"),
    title: z.string().min(1).max(256),
    body: z.string().min(1).max(12000),
    remaining: z
      .array(z.object({ title: z.string().min(1).max(120), scope: z.string().min(1).max(4000) }))
      .min(1)
      .max(3)
      .optional(),
    labels: PullRequestLabelsSchema.optional(),
  }),
  z.object({ type: z.literal("closeout"), progress: RunnerCloseoutProgressSchema }),
  z.object({ type: z.literal("candidate"), sha: z.string().regex(/^[a-f0-9]{40}$/) }),
  z.object({
    type: z.literal("closeout_policy"),
    includeRulecheckMode: z.literal(true).optional(),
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
  }),
  RunnerTestPermitEventSchema,
  z.object({ type: z.literal("ci_rerun"), reason: z.string().min(1).max(2000) }),
  z.object({ type: z.literal("remember"), operations: RunnerRememberOperationsSchema }),
  z.object({ type: z.literal("recall"), ...recallFields }).refine(...oneRecallTarget),
  z.object({
    type: z.literal("tool"),
    name: HostToolNameSchema,
    arguments: HostToolArgumentsSchema,
  }),
  z.object({ type: z.literal("repository"), repository: RunnerRepositoryNameSchema }),
  RunnerPreviewEventSchema,
  z.object({ type: z.literal("completed") }),
  z.object({ type: z.literal("failed"), message: z.string().max(16384) }),
]);

export type RunnerEvent = z.infer<typeof RunnerEventSchema>;
