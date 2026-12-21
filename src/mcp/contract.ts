import { z } from "zod";
import { TASK_MODES } from "../core";

/**
 * The runtime-visibility contract of Paws' MCP endpoint: tool names, limits, the scope a
 * connection grant carries, and the schemas of every tool's input and structured output.
 *
 * Every read tool here is read-only. A read tool answers from facts Paws already stored: it never
 * dispatches a run, takes a runner slot, spends model quota, reconciles, or calls a tracker,
 * GitHub or a runner to fill a gap. What it cannot see it reports as `unknown`, `stale` or
 * `partial`, never as running.
 */

/** The one canonical MCP route. There is no `/api/mcp`. */
export const MCP_PATH = "/mcp";

/** Scope a connection grant needs for every tool in this file. */
export const RUNTIME_READ_SCOPE = "paws:runtime:read";

/**
 * Scope a connection grant needs for the write tools. Only a member's fresh consent grants it: a
 * connection made before write tools existed keeps the scopes it had.
 */
export const WORK_WRITE_SCOPE = "paws:work:write";

/** Every scope a client may ask for. The read scope is always part of a grant. */
export const MCP_SCOPES = [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE] as const;

/** Protocol revisions the endpoint serves. Legacy revisions are served statelessly. */
export const MCP_PROTOCOL_VERSIONS = {
  current: "2026-07-28",
  /** Kept for SDK clients that still open with `initialize`; Claude Code 2.1.353 does not. */
  legacy: ["2025-11-25", "2025-06-18", "2025-03-26"],
} as const;

export const RUNTIME_TOOL_NAMES = [
  "list_work",
  "get_work",
  "get_work_events",
  "get_work_checks",
  "get_capacity",
] as const;
export type RuntimeToolName = (typeof RUNTIME_TOOL_NAMES)[number];

/** Bounds every tool keeps. A result over `maxResultBytes` drops items and says so. */
export const RUNTIME_LIMITS = {
  defaultPageItems: 20,
  maxPageItems: 50,
  defaultEvents: 50,
  maxEvents: 100,
  maxAttempts: 5,
  maxChecksPerAttempt: 40,
  maxTextChars: 500,
  maxResultBytes: 64 * 1024,
  maxIdChars: 200,
  maxCursorChars: 200,
} as const;

/** Evidence older than this is `stale`. Matches the runner lease grace. */
export const STALE_AFTER_MS = 5 * 60_000;

/**
 * What a call may read: the member behind the grant, narrowed by the grant. `repositories` is
 * the member's current effective repository access intersected with the grant's list; it is
 * recomputed on every request and never comes from a tool argument.
 */
export interface RuntimeReadScope {
  workspaceId: string;
  userId: string;
  grantId: string;
  clientId: string;
  repositories: readonly string[];
  /** Optional narrowing to named sessions (work groups) the grant was made for. */
  sessions: readonly string[] | null;
}

// ---------------------------------------------------------------------------
// Shared pieces

const Iso = z.string().describe("An ISO 8601 time.");
const Text = z.string().max(RUNTIME_LIMITS.maxTextChars);

export const EVIDENCE_STATES = ["fresh", "stale", "unknown", "partial"] as const;
export type EvidenceState = (typeof EVIDENCE_STATES)[number];

/**
 * How much the answer can be trusted. `fresh`: every fact was observed within
 * `STALE_AFTER_MS`. `stale`: the newest fact is older. `unknown`: Paws has no fact for it.
 * `partial`: some facts are missing; `missing` names them.
 */
export const EvidenceSchema = z.object({
  state: z.enum(EVIDENCE_STATES),
  observedAt: Iso.nullable(),
  missing: z.array(z.string()).max(10).optional(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

const LinkSchema = z.object({ label: z.string(), href: z.string() });

/** The public work-item states the dashboard already shows; no second state machine. */
export const WORK_STATES = [
  "queued",
  "planning",
  "running",
  "awaiting_input",
  "verifying",
  "merge_queue",
  "merged",
  "completed",
  "stopped",
  "needs_human",
] as const;

/** Where the work came from and when Paws stored it. A tracker delegation alone is not admission. */
export const IntakeSchema = z.object({
  source: z.enum(["linear", "paws"]),
  /** The tracker key or Paws key people use for it. */
  key: z.string(),
  receivedAt: Iso.nullable(),
});

/** The engine's view: the committed work-item state and how long it has held. */
export const EngineSchema = z.object({
  state: z.enum(WORK_STATES),
  since: Iso.nullable(),
  version: z.number().int().nullable(),
});

export const EXECUTION_STATES = [
  "executing",
  "waiting",
  "not_executing",
  "finished",
  "unknown",
] as const;

/**
 * What Paws can prove is happening now. `executing` needs a live runner lease (`runner_lease`)
 * or a claimed job lock (`job_claim`); an old `running` state with neither is `not_executing`
 * or `unknown`, never `executing`.
 */
export const ExecutionSchema = z.object({
  state: z.enum(EXECUTION_STATES),
  proof: z.enum(["runner_lease", "job_claim"]).nullable(),
  runner: z.string().nullable(),
  phase: z.enum(["preparing", "agent"]).nullable(),
  since: Iso.nullable(),
  evidence: EvidenceSchema,
});

export const WAIT_KINDS = [
  "slot",
  "quota",
  "runner",
  "person",
  "blocked",
  "overlap",
  "cap",
  "paused",
  "project",
  "ci",
  "merge",
  "other",
] as const;

/** Why the work is not moving, and what would unblock it. */
export const WaitSchema = z.object({
  kind: z.enum(WAIT_KINDS),
  text: Text,
  until: Iso.nullable(),
  blockers: z.array(z.string()).max(20),
});

/** The exact run, attempt and commit the answer is about. */
export const AttemptSchema = z.object({
  attempt: z.number().int().min(0),
  runId: z.string().nullable(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
});

export const PullRequestSchema = z.object({
  number: z.number().int(),
  url: z.string(),
  state: z.enum(["open", "merged", "closed"]).nullable(),
  /** GitHub's required CI, a separate fact from Closeout. */
  ci: z.enum(["pending", "passed", "failed"]).nullable(),
  mergedAt: Iso.nullable(),
});

export const WorkSummarySchema = z.object({
  id: z.string(),
  title: Text,
  repository: z.string().nullable(),
  intake: IntakeSchema,
  engine: EngineSchema,
  execution: ExecutionSchema,
  wait: WaitSchema.nullable(),
  attempt: AttemptSchema,
  pullRequest: PullRequestSchema.nullable(),
  links: z.array(LinkSchema).max(10),
});
export type WorkSummary = z.infer<typeof WorkSummarySchema>;

export const WorkDetailSchema = WorkSummarySchema.extend({
  phase: z
    .object({ code: z.string(), text: Text, since: Iso.nullable(), lastSignalAt: Iso.nullable() })
    .nullable(),
  blocks: z.array(z.string()).max(50),
  followUps: z
    .array(z.object({ id: z.string(), title: Text.nullable(), state: z.string().nullable() }))
    .max(50),
  closeout: z
    .object({
      decision: z.enum(["accepted", "rejected", "exhausted", "running", "blocked"]),
      attempt: z.number().int(),
      maxAttempts: z.number().int(),
      head: z.string().nullable(),
      failingCheck: z.string().nullable(),
    })
    .nullable(),
});
export type WorkDetail = z.infer<typeof WorkDetailSchema>;

const Page = {
  cursor: z
    .string()
    .max(RUNTIME_LIMITS.maxCursorChars)
    .optional()
    .describe("The nextCursor of the previous page. Omit for the first page."),
};
const WorkId = z
  .string()
  .min(1)
  .max(RUNTIME_LIMITS.maxIdChars)
  .describe("The work item's key, as list_work returns it, for example PAS-123.");

const Envelope = {
  generatedAt: Iso,
  evidence: EvidenceSchema,
};

// ---------------------------------------------------------------------------
// Tool inputs and outputs

export const ListWorkInput = z.object({
  state: z
    .enum(["open", "finished", "all"])
    .default("open")
    .describe("open: not merged, completed or stopped. finished: those, from the last 24 hours."),
  repository: z.string().max(200).optional().describe("owner/name. Only narrows; never widens."),
  limit: z.number().int().min(1).max(RUNTIME_LIMITS.maxPageItems).optional(),
  ...Page,
});
export const ListWorkOutput = z.object({
  ...Envelope,
  items: z.array(WorkSummarySchema).max(RUNTIME_LIMITS.maxPageItems),
  nextCursor: z.string().nullable(),
  truncated: z.boolean(),
});
export type ListWorkResult = z.infer<typeof ListWorkOutput>;

export const GetWorkInput = z.object({ id: WorkId });
export const GetWorkOutput = z.object({ ...Envelope, work: WorkDetailSchema });
export type GetWorkResult = z.infer<typeof GetWorkOutput>;

export const WorkEventSchema = z.object({
  at: Iso,
  kind: z.enum(["transition", "restart", "ask", "ci_rerun"]),
  from: z.string(),
  to: z.string(),
  event: z.string(),
  reason: Text.nullable(),
  actor: z.string().nullable(),
});
export const GetWorkEventsInput = z.object({
  id: WorkId,
  limit: z.number().int().min(1).max(RUNTIME_LIMITS.maxEvents).optional(),
  ...Page,
});
export const GetWorkEventsOutput = z.object({
  ...Envelope,
  id: z.string(),
  attempt: AttemptSchema,
  /** Newest first. */
  events: z.array(WorkEventSchema).max(RUNTIME_LIMITS.maxEvents),
  nextCursor: z.string().nullable(),
  truncated: z.boolean(),
});
export type GetWorkEventsResult = z.infer<typeof GetWorkEventsOutput>;

/**
 * One check's outcome at one head. `carried`: accepted on an earlier head and carried over.
 * `bypassed`: a person bypassed it for one commit. `awaiting_person`: waits for an approval.
 * `missing`: Paws has no evidence for it.
 */
export const CHECK_OUTCOMES = [
  "passed",
  "failed",
  "running",
  "pending",
  "skipped",
  "carried",
  "bypassed",
  "awaiting_person",
  "blocked",
  "stopped",
  "missing",
] as const;
export const CheckSchema = z.object({
  id: z.string(),
  kind: z.enum(["setup", "command", "review", "evidence", "rule"]),
  outcome: z.enum(CHECK_OUTCOMES),
  detail: Text.nullable(),
  exitCode: z.number().int().nullable(),
  failedTests: z.number().int().nullable(),
  testSelection: z.enum(["full", "selected"]).nullable(),
});
export const CloseoutAttemptSchema = z.object({
  number: z.number().int(),
  decision: z.enum(["accepted", "rejected", "exhausted", "running", "blocked"]),
  base: z.string().nullable(),
  head: z.string().nullable(),
  startedAt: Iso.nullable(),
  checks: z.array(CheckSchema).max(RUNTIME_LIMITS.maxChecksPerAttempt),
  checksTruncated: z.boolean(),
});
export const GetWorkChecksInput = z.object({
  id: WorkId,
  attempt: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("One Closeout attempt. Omit for the newest."),
});
export const GetWorkChecksOutput = z.object({
  ...Envelope,
  id: z.string(),
  head: z.string().nullable(),
  /** GitHub's required CI for the pull request head, apart from Closeout. */
  ci: z
    .object({ state: z.enum(["pending", "passed", "failed"]), failed: z.array(z.string()).max(20) })
    .nullable(),
  attempts: z.array(CloseoutAttemptSchema).max(RUNTIME_LIMITS.maxAttempts),
});
export type GetWorkChecksResult = z.infer<typeof GetWorkChecksOutput>;

export const GetCapacityInput = z.object({});
/**
 * Coarse capacity the caller's work can use. Shared runners count only as totals: no other
 * member's work, title or runner session appears here.
 */
export const GetCapacityOutput = z.object({
  ...Envelope,
  slots: z.object({ used: z.number().int(), total: z.number().int() }).nullable(),
  runners: z.object({ online: z.number().int(), total: z.number().int() }).nullable(),
  accounts: z
    .array(
      z.object({
        agent: z.string(),
        state: z.enum(["available", "limited", "needs_sign_in", "unknown"]),
        resetsAt: Iso.nullable(),
      }),
    )
    .max(20),
  /** The caller's own work waiting for a slot, quota or runner. */
  waiting: z.object({ slot: z.number().int(), quota: z.number().int(), runner: z.number().int() }),
});
export type GetCapacityResult = z.infer<typeof GetCapacityOutput>;

/**
 * Errors a tool returns in its result (`isError`). `not_found` also covers work outside the
 * caller's scope, so a reply never tells whether hidden work exists. Authentication and
 * authorization failures never reach a tool: the HTTP layer answers them with 401 or 403.
 */
export const RUNTIME_ERROR_CODES = [
  "not_found",
  "invalid_cursor",
  "too_large",
  "unavailable",
] as const;
export type RuntimeErrorCode = (typeof RUNTIME_ERROR_CODES)[number];
export const RuntimeErrorSchema = z.object({
  code: z.enum(RUNTIME_ERROR_CODES),
  message: Text,
});

// ---------------------------------------------------------------------------
// Write tools. They go through one write core: the write scope, the connection's request limit,
// one audit record per call, and one `not_found` for a target the connection can't reach.

export const WRITE_TOOL_NAMES = ["add_work", "start_work"] as const;
export type WriteToolName = (typeof WRITE_TOOL_NAMES)[number];

export const WRITE_LIMITS = {
  maxTitleChars: 200,
  maxBriefChars: 20_000,
  maxCriteriaChars: 5_000,
  maxKeyChars: 120,
} as const;

export const AddWorkInput = z.object({
  title: z.string().trim().min(1).max(WRITE_LIMITS.maxTitleChars),
  brief: z
    .string()
    .trim()
    .min(1)
    .max(WRITE_LIMITS.maxBriefChars)
    .describe("What the work is about."),
  acceptanceCriteria: z.string().max(WRITE_LIMITS.maxCriteriaChars).optional(),
  repository: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
    .max(200)
    .optional()
    .describe(
      "owner/repo of a repository this connection can see. Leave it out to pick one later.",
    ),
  mode: z.enum(TASK_MODES).default("code"),
  idempotencyKey: z
    .string()
    .min(1)
    .max(WRITE_LIMITS.maxKeyChars)
    .describe("The same key returns the work item the first call added."),
});
export type AddWorkRequest = z.infer<typeof AddWorkInput>;

export const AddWorkOutput = z.object({
  key: z.string(),
  /** The work item's page in the dashboard. */
  address: z.string(),
  /** `proposed` for new work: it waits until a person starts it in the dashboard. */
  state: z.string(),
  /** True when the idempotency key returned an item an earlier call added. */
  replayed: z.boolean(),
});
export type AddWorkResult = z.infer<typeof AddWorkOutput>;

export const StartWorkInput = z.object({ id: WorkId });
export const StartWorkOutput = z.object({
  key: z.string(),
  address: z.string(),
  /** `requested`: the start waits for a person to approve it in the dashboard. */
  start: z.literal("requested"),
});
export type StartWorkResult = z.infer<typeof StartWorkOutput>;

/**
 * Errors a write tool returns in its result. `not_found` covers a missing target and one the
 * connection can't reach, and names no id. Every message is the fixed string below.
 */
export const WRITE_ERRORS = {
  not_found: "No work item or repository by that name is reachable through this connection.",
  not_allowed: "The member behind this connection can't add or start work.",
  not_proposed: "This work item is not waiting to start.",
  invalid_input: "The input is not valid for this tool.",
  unavailable: "Paws could not finish the call. Try again.",
} as const;
export type WriteErrorCode = keyof typeof WRITE_ERRORS;
