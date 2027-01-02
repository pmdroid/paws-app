import { z } from "zod";
import { REJECTED_COMMITS, usageLimitCause } from "../core";
import { RunnerAccountSchema } from "./accounts";
import { RunnerArtifactSchema } from "./artifacts";
import { RUNNER_HANDOVER_FAILURES } from "./commands";
import { HostToolArgumentsSchema } from "./host-tools";

export const RUNNER_RESULT_BODY_LIMIT = 1_048_576;
const resultMetadataBudget = 131_072;
const usageCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const RUNNER_TOOL_FAILURES = [
  "timed_out",
  "checksum",
  "download",
  "size_limit",
  "configuration",
  "history",
  "https_destination",
  "output_format",
  "shared_runner",
  "sandbox",
] as const;
export type RunnerToolFailure = (typeof RUNNER_TOOL_FAILURES)[number];

/* Security: The kind and the commits only. Names and addresses of their authors stay in the message. */
export const CommitAttributionSchema = z.strictObject({
  kind: z.enum(["author", "coauthor"]),
  commits: z.array(z.string().regex(/^[a-f0-9]{40}$/)).max(REJECTED_COMMITS),
});

/* Invariant: What the agent's own plugin made of its error. Paws decides from the kind, never from the message. "model_not_listed" is the one kind that the runner finds out itself. */
export const AgentFailureSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("usage_limit"),
    resetsAt: z.number().int().positive().optional(),
    keyUsedUp: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal("signed_out") }),
  z.strictObject({ kind: z.literal("provider") }),
  z.strictObject({ kind: z.literal("model_missing") }),
  z.strictObject({ kind: z.literal("model_not_listed"), model: z.string().max(512) }),
  z.strictObject({ kind: z.literal("context_too_long") }),
  z.strictObject({ kind: z.literal("refusal") }),
  z.strictObject({ kind: z.literal("unknown") }),
]);

export function agentCause(failure: z.infer<typeof AgentFailureSchema>): string {
  switch (failure.kind) {
    case "usage_limit":
      return usageLimitCause(failure.resetsAt ?? null);
    case "signed_out":
      return "the agent is not signed in.";
    case "provider":
    case "unknown":
      return "api_error: temporary provider failure.";
    case "model_missing":
      return "the agent's account can't use this model.";
    case "model_not_listed":
      return `Agent does not advertise model ${failure.model}.`;
    case "context_too_long":
      return "the session is too long for the agent's model.";
    case "refusal":
      return "the agent's provider refused this request.";
    default:
      return failure satisfies never;
  }
}

export const RunnerResultSchema = z.strictObject({
  executionId: z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  commandId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  role: z.enum(["implementer", "reviewer"]),
  stopReason: z.enum([
    "end_turn",
    "max_tokens",
    "max_turn_requests",
    "refusal",
    "cancelled",
    "timeout",
    "error",
  ]),
  timedOut: z.boolean(),
  cancelled: z.boolean(),
  interrupted: z.boolean().optional(),
  authRequired: z.boolean(),
  agentExited: z.boolean(),
  sessionId: z.string().max(512).optional(),
  account: RunnerAccountSchema.optional(),
  errorMessage: z.string().max(16384).optional(),
  failureReason: z.enum(["out_of_memory", "worker_stalled", "preparation_failed"]).optional(),
  agentFailure: AgentFailureSchema.optional(),
  identity: z
    .strictObject({
      session: z.string().max(512),
      model: z.string().max(512),
      provider: z.string().max(512),
    })
    .optional(),
  candidateSha: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  reviewText: z
    .string()
    .max(524288)
    .refine(
      (text) =>
        Buffer.byteLength(JSON.stringify(text)) <= RUNNER_RESULT_BODY_LIMIT - resultMetadataBudget,
      "Runner review exceeds the maximum JSON request size",
    )
    .optional(),
  closeoutReport: z.string().max(65_536).optional(),
  toolReport: z
    .strictObject({
      name: z.string().min(1).max(64),
      exitCode: z.number().int(),
      durationMs: z.number().int().nonnegative(),
      output: RunnerArtifactSchema,
      stderrTail: z.string().max(8192),
    })
    .optional(),
  tokens: z.number().int().nonnegative().optional(),
  agentLimits: z
    .array(
      z.strictObject({
        window: z.string().min(1).max(32),
        usedPercent: z.number().min(0).max(100),
        resetsAt: z.number().int().positive().nullable(),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
  usage: z
    .strictObject({
      tokens: z
        .strictObject({
          input: usageCount,
          output: usageCount,
          total: usageCount,
          thought: usageCount.optional(),
          cachedRead: usageCount.optional(),
          cachedWrite: usageCount.optional(),
        })
        .optional(),
      cost: z
        .strictObject({
          amount: z
            .number()
            .finite()
            .min(0)
            .refine((amount) => Math.round(amount * 1_000_000) < 2 ** 63),
          currency: z.string().regex(/^[A-Z]{3}$/),
        })
        .optional(),
      sessionId: z.string().max(256).optional(),
    })
    .optional(),
  handedOver: z.literal(true).optional(),
  handoverFailure: z.enum(RUNNER_HANDOVER_FAILURES).optional(),
  missingObjects: z
    .strictObject({
      commit: z.string().regex(/^[a-f0-9]{40}$/),
      objects: z
        .array(z.string().regex(/^[a-f0-9]{40,64}$/))
        .min(1)
        .max(100),
    })
    .optional(),
  attribution: CommitAttributionSchema.optional(),
  toolFailure: z.enum(RUNNER_TOOL_FAILURES).optional(),
});

export type RunnerResult = z.infer<typeof RunnerResultSchema>;

export const agentNotReadyMessage = (agent: string) =>
  `The installed ${agent} program is not ready, or asks for more than Paws allows.`;

export function agentNotReady(agent: string, message: string | undefined): boolean {
  return message === agentNotReadyMessage(agent);
}

export const LOOK_COMMANDS = { most: 100, length: 500 };

const RunnerLookResultSchema = z.strictObject({
  answer: HostToolArgumentsSchema,
  /* Invariant: The runner writes these two. The agent can't say that it ran something else, or somewhere else. */
  commands: z.array(z.string().min(1).max(LOOK_COMMANDS.length)).max(LOOK_COMMANDS.most),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
});

export const RunnerHelperResultSchema = RunnerResultSchema.omit({
  candidateSha: true,
  reviewText: true,
  closeoutReport: true,
  toolReport: true,
  handedOver: true,
  handoverFailure: true,
  missingObjects: true,
  attribution: true,
  toolFailure: true,
}).extend({
  role: z.literal("implementer"),
  text: z
    .string()
    .max(524_288)
    .refine(
      (text) =>
        Buffer.byteLength(JSON.stringify(text)) <= RUNNER_RESULT_BODY_LIMIT - resultMetadataBudget,
    ),
  replies: z.array(z.string().min(1).max(4000)).min(1).max(5).optional(),
  startWork: z.string().min(1).max(4000).optional(),
  look: RunnerLookResultSchema.optional(),
});

export type RunnerLookResult = z.infer<typeof RunnerLookResultSchema>;
export type RunnerHelperResult = z.infer<typeof RunnerHelperResultSchema>;
