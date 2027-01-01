import { z } from "zod";
import { MCP_WRITE_STATUSES } from "../db";
import type {
  MemberControlAction,
  MemberReceipt,
  MemberRefusal,
  MemberWork,
  MemberWorkDetail,
} from "../plugins";

/* Invariant: The limits of what a request from outside may read and change, and the scopes a connection grant carries. A read answers from facts Paws already stored: it never dispatches a run, takes a runner slot, spends model quota, reconciles, or calls a tracker, GitHub or a runner to fill a gap. */

export const RUNTIME_READ_SCOPE = "paws:runtime:read";

/* Invariant: Scope a connection grant needs to add and start work. It always comes with the read scope. */
export const WORK_WRITE_SCOPE = "paws:work:write";

export const WORK_CONTROL_SCOPE = "paws:work:control";

export const MCP_SCOPES = [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE, WORK_CONTROL_SCOPE] as const;

export const RUNTIME_LIMITS = {
  defaultEvents: 50,
  maxEvents: 100,
  maxAttempts: 5,
  maxChecksPerAttempt: 40,
  maxTextChars: 500,
  maxIdChars: 200,
  maxQuestionOptions: 20,
  maxAccounts: 20,
} as const;

export const STALE_AFTER_MS = 5 * 60_000;

/* Invariant: What a call may read: the member behind the grant, narrowed by the grant. `repositories` is the member's current effective repository access intersected with the grant's list; it is recomputed on every request and never comes from a plugin. */
export interface RuntimeReadScope {
  workspaceId: string;
  userId: string;
  grantId: string;
  clientId: string;
  repositories: readonly string[];
  sessions: readonly string[] | null;
  write?: boolean;
  startRepositories?: readonly string[];
  grantRepositories?: readonly string[] | null;
  scopes?: readonly string[];
}

export type WorkSummary = MemberWork;
export type WorkDetail = MemberWorkDetail;

export const ATTACHMENT_TEXT_BYTES = 32_768;

export const WORK_WRITE_LIMITS = {
  maxTitleChars: 200,
  maxBriefChars: 16_384,
  maxAcceptanceChars: 16_384,
  maxKeyChars: 200,
  maxAddWorkKeyChars: 64,
  maxLabels: 20,
  maxLabelChars: 60,
  maxProjectChars: 120,
  maxUnfinishedPerMember: 20,
} as const;

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]+$/;

export const MCP_ATTACHMENT_LIMITS = {
  maxBytes: 1_048_576,
  maxBodyBytes: 1_572_864,
  maxNameChars: 1024,
} as const;

const Id = z.string().min(1).max(RUNTIME_LIMITS.maxIdChars);
const Key = z.string().min(1).max(WORK_WRITE_LIMITS.maxKeyChars);
const Repository = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
  .max(RUNTIME_LIMITS.maxIdChars);

/* Security: A plugin hands on what a stranger's program sent, so Paws checks every input itself. The writer checks the sizes of new work, because it also keeps a record of what it refused. */
export const INPUTS = {
  id: Id,
  list: z.object({
    state: z.enum(["open", "finished", "all"]).default("open"),
    repository: z.string().max(RUNTIME_LIMITS.maxIdChars).optional(),
  }),
  events: z.object({
    id: Id,
    offset: z.number().int().min(0).default(0),
    limit: z
      .number()
      .int()
      .min(1)
      .max(RUNTIME_LIMITS.maxEvents)
      .default(RUNTIME_LIMITS.defaultEvents),
  }),
  checks: z.object({ id: Id, attempt: z.number().int().min(1).optional() }),
  add: z.object({
    title: z.string(),
    brief: z.string(),
    acceptanceCriteria: z.string().optional(),
    repository: Repository.optional(),
    project: z.string().optional(),
    labels: z.array(z.string()).optional(),
    idempotencyKey: z.string(),
  }),
  start: z.object({ id: Id, idempotencyKey: Key }),
  dependencies: z.object({ key: Id, dependsOn: z.array(Id).max(100) }),
  control: z.object({
    workId: Id,
    expectedVersion: z.number().int().min(0),
    idempotencyKey: z.string().min(8).max(200),
  }),
  addFile: z.object({
    workId: Id,
    name: z.string().min(1).max(MCP_ATTACHMENT_LIMITS.maxNameChars),
    contentBase64: z.string().max(MCP_ATTACHMENT_LIMITS.maxBodyBytes),
    idempotencyKey: Key,
  }),
  removeFile: z.object({ id: Id, idempotencyKey: Key }),
};

const Iso = z.string().describe("An ISO 8601 time.");
const Text = z.string().max(RUNTIME_LIMITS.maxTextChars);

export type WorkControlAction = MemberControlAction;

export const WorkControlReceiptSchema = z.object({
  receiptId: z.string(),
  status: z.enum(MCP_WRITE_STATUSES),
  reason: Text.nullable(),
  action: z.enum(["pause", "resume", "stop"]),
  workId: z.string(),
  target: z
    .object({
      repository: z.string().nullable(),
      state: z.string(),
      version: z.number().int(),
      runId: z.string().nullable(),
    })
    .nullable(),
  effects: z.array(Text).max(5),
  preApproved: z.boolean(),
  requestedAt: Iso,
  decidedAt: Iso.nullable(),
});
export type WorkControlReceipt = MemberReceipt;

export interface WorkControlCall {
  action: WorkControlAction;
  workId: string;
  expectedVersion: number;
  idempotencyKey: string;
}

export interface WorkControl {
  request(scope: RuntimeReadScope, call: WorkControlCall): Promise<WorkControlReceipt>;
}

export const WORK_CONTROL_EFFECTS: Record<WorkControlAction, readonly string[]> = {
  pause: ["The agent's current turn stops.", "The work waits, paused, until someone resumes it."],
  resume: ["The paused work goes back to its agent."],
  stop: ["The work ends for good and can't be resumed.", "Paws may close its pull request."],
};

export type RefusalCode = MemberRefusal;
