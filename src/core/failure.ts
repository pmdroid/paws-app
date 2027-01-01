import { isCodeHostError } from "./code-host-error";
import { isIssueSourceRateLimit } from "./issue-source-rate-limit";
import { retryBackoffMs } from "./backoff";
import { isTransientDatabaseError } from "./error-summary";
import { UserFacingError } from "./user-facing-error";

/* Invariant: Each of these says what Paws found out about the work, so it is more than one call that failed. */
const WORK_ERROR_NAMES = new Set([
  "ReconciliationAuthorityChangedError",
  "AgentServiceError",
  "RetryableRunnerError",
  "UsageLimitPause",
  "RunnerWorkFencedError",
  "RunnerUnavailableError",
  "RunnerCapacityWait",
  "RunnerSetupRequired",
  "AccountPolicyUnavailable",
  "PawsShutdown",
  "CloseoutWaiting",
]);

const TRANSIENT_ERROR_NAMES = new Set([
  ...WORK_ERROR_NAMES,
  "TimeoutError",
  "GitTransportError",
  "RepositoryUnavailableError",
  "PolicyFetchError",
  "RemoteStartUnverified",
  "HostDiskFullError",
  "CheckpointLookupFailed",
]);

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TRANSIENT_GIT =
  /timed? ?out|operation too slow|connection (?:reset|refused|closed)|could not resolve host|temporary failure in name resolution|failed to connect to|remote end hung up unexpectedly|early eof|rpc failed; curl|gnutls|ssl_(?:read|connect|error)|returned error: 5\d\d|\bhttp\/?[\d.]* 5\d\d\b|internal server error|bad gateway|service unavailable|gateway timeout/i;

export function isTransientGitError(stderr: string): boolean {
  return TRANSIENT_GIT.test(stderr);
}

const DISK_FULL = /Out of diskspace|No space left on device|\bENOSPC\b/i;
const DISK_FULL_REASON = "Paws's host is out of disk space";

export function isDiskFullText(text: string): boolean {
  return DISK_FULL.test(text);
}

export class HostDiskFullError extends Error {
  override readonly name = "HostDiskFullError";
  constructor(
    readonly path: string | null,
    readonly freeBytes: number | null,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(
      `${path === null || freeBytes === null ? DISK_FULL_REASON : `${DISK_FULL_REASON} (${path}, ${formatBytes(freeBytes)} left)`}: ${detail.trim()}`,
      options,
    );
  }
}

export type RecoveryStop = { where: string; reason: string };

export class RecoveryBudgetExhausted extends Error {
  override readonly name = "RecoveryBudgetExhausted";
  constructor(
    readonly attempts: number,
    readonly stops: readonly RecoveryStop[],
    readonly repeated: boolean,
    cause: Error,
  ) {
    super(
      repeated
        ? `The same failure happened twice in a row on different runners after ${attempts} attempts`
        : `Runner recovery budget exhausted after ${attempts} attempts`,
      { cause },
    );
  }
}

export function recoveryBudgetIn(error: unknown): RecoveryBudgetExhausted | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof RecoveryBudgetExhausted) return current;
    current = current.cause;
  }
  return null;
}

export function hostDiskFullReason(text: string | null): string | null {
  if (!text) return null;
  const named = /Paws's host is out of disk space(?: \([^)]*\))?/.exec(text);
  return named ? named[0] : isDiskFullText(text) ? DISK_FULL_REASON : null;
}

export function isHostDiskFull(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 3) return false;
  const { name, code, message, stderr, cause } = error as Record<string, unknown>;
  if (name === "HostDiskFullError" || code === "ENOSPC") return true;
  if ([message, stderr].some((text) => typeof text === "string" && isDiskFullText(text)))
    return true;
  return isHostDiskFull(cause, depth + 1);
}

export function normalizeFailure(text: string, identifier?: string): string {
  const message = identifier
    ? text.replaceAll(identifier, (match, index: number) =>
        /[\w-]/.test(text.charAt(index - 1)) || /[\w-]/.test(text.charAt(index + match.length))
          ? match
          : "<id>",
      )
    : text;
  return message
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "<id>")
    .replace(/(?:[~.]{0,2}\/|\b[\w.-]+\/)[^\s'"`:,;()]*/g, "<path>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,64}\b/gi, "<sha>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export const MAX_TRANSIENT_RETRIES = 5;
export const MAX_STARTUP_RETRIES = 3;
export const TRANSIENT_RETRY_BASE_MS = 30_000;
export const TRANSIENT_RETRY_CAP_MS = 10 * 60_000;
export const RUNNER_CAPACITY_WAIT_MS = 60 * 60_000;
const PLACEMENT_WAIT_POLLS = [20, 60, 120, 240];

export function placementWaitMs(attempt: number, pollIntervalMs = 250) {
  return pollIntervalMs * PLACEMENT_WAIT_POLLS[Math.min(attempt, PLACEMENT_WAIT_POLLS.length - 1)]!;
}

export function resumeRetrySpreadMs(delayMs: number, random: () => number = Math.random): number {
  return Math.floor(random() * Math.min(delayMs / 5, 5_000));
}

export type RunnerAccountLimit = {
  runnerId: string;
  agent: string;
  provider?: string;
  model: string | null;
  role: "implementer" | "reviewer";
  purpose: "prepare" | "work" | "helper";
  catalog: boolean;
};

export class RunnerUnavailableError extends Error {
  override readonly name = "RunnerUnavailableError";
}

/* Invariant: A queued item became blocked before dispatch or assignment; it stays queued. */
export class RunnerBlockedError extends Error {
  override readonly name = "RunnerBlockedError";
}

export class RunnerCapacityWait extends Error {
  override readonly name = "RunnerCapacityWait";
  readonly runnerIds: readonly string[];
  constructor(
    busy: readonly string[] | { ids: readonly string[]; names: readonly string[] },
    readonly holdMs?: number,
    rejections: readonly string[] = [],
    readonly modelWait = false,
    readonly accountLimits: readonly RunnerAccountLimit[] = [],
    readonly modelProbe?: { agent: string; runnerIds: readonly string[] },
    readonly runnerFault = false,
    // Why: Closeout and the merge queue can't be held for a sign-in, so the wait carries the one that the requester has to give.
    readonly signIn?: AgentSignInNeed,
  ) {
    const runnerIds = "ids" in busy ? busy.ids : busy;
    const busyNames = "names" in busy ? busy.names : [];
    super(
      runnerIds.length
        ? busyNames.length
          ? `Waiting for a free slot on runner ${busyNames.join(", ")}`
          : "Waiting for a free runner slot"
        : rejections.length === 0 || rejections.some((entry) => entry.endsWith(": offline"))
          ? `Waiting for a runner to come online${rejections.length ? ` (${rejections.join("; ")})` : ""}`
          : `Waiting for a runner that can take this run (${rejections.join("; ")})`,
    );
    this.runnerIds = runnerIds;
  }
}

/* Invariant: Nothing failed. Closeout asked for these executions and goes on when they ended, on any control plane. */
export class CloseoutWaiting extends Error {
  override readonly name = "CloseoutWaiting";
  constructor(readonly executions: readonly string[]) {
    super("Closeout waits for its checks and reviews.");
  }
}

/* Invariant: Nothing failed. The agent's turn runs without this control plane, or it can't start yet, and the item's job
 * goes on at `lookAt`, or earlier when something happened. `kept` is what the next look needs, and the job saves it.
 */
export class TurnAway extends Error {
  override readonly name = "TurnAway";
  constructor(
    readonly turn: FollowedTurn | PausedTurn,
    readonly lookAt: number,
  ) {
    super(
      turn.execution === undefined
        ? "The agent's next turn waits."
        : "The agent's turn runs on its runner.",
    );
  }
}

export type FollowedTurn = {
  execution: string;
  /* Invariant: How many looks in a row ended because a call failed. */
  failed?: number;
  kept: Record<string, unknown>;
  loop?: Record<string, unknown>;
};

/* Invariant: No turn of this run is open. The next one waits for an account or for another runner. */
export type PausedTurn = {
  execution?: undefined;
  run: string;
  kept: Record<string, unknown>;
  loop?: Record<string, unknown>;
};

export class RunnerModelUnavailable extends RunnerCapacityWait {
  constructor(
    readonly role: "implementer" | "reviewer",
    readonly agent: string,
    readonly model: string,
    readonly alternatives: readonly string[],
    details: readonly string[],
  ) {
    super([], undefined, details, true);
  }
}

export class ReviewerModelConflict extends RunnerCapacityWait {
  constructor(
    readonly implementation: string,
    readonly alternatives: readonly string[],
  ) {
    super([], undefined, []);
  }
}

export const HANG_ASK_AFTER = 3;

export class AgentHungError extends Error {
  override readonly name = "AgentHungError";
  constructor(
    readonly runnerName: string,
    readonly runIds: readonly string[],
    readonly hangs: number,
    readonly minutes: number,
  ) {
    super(
      `The agent hung ${hangs} times in a row after its first tool call on ${runnerName} (runs ${runIds.join(", ")}).`,
    );
  }
}

export class RemoteRunTimedOut extends Error {
  override readonly name = "RemoteRunTimedOut";
  constructor() {
    super("Remote run timed out");
  }
}

export class SavedWorkRewritten extends Error {
  override readonly name = "SavedWorkRewritten";
  constructor(
    readonly branch: string,
    readonly saved: string,
    readonly tip: string,
  ) {
    super(
      `${branch} was rewritten after Paws saved the work at ${saved.slice(0, 7)}: it now ends at ${tip.slice(0, 7)}.`,
    );
  }
}

export class SavedWorkNotOnBranch extends Error {
  override readonly name = "SavedWorkNotOnBranch";
  constructor(
    readonly branch: string,
    readonly saved: string,
    readonly tip: string,
  ) {
    super(
      `${branch} now ends at ${tip.slice(0, 7)}, which Paws did not push, and it does not hold the saved work at ${saved.slice(0, 7)}.`,
    );
  }
}

export type RunnerSetupNeed =
  | { reason: "no-runner" }
  | {
      reason: "no-agent-account";
      agent: string;
      provider?: string;
      forReviews?: boolean;
      type?: "subscription" | "api_key";
      // Why: When the workspace pays, an admin adds its key and the requester can't.
      workspace?: boolean;
    }
  | {
      reason: "agent-not-signed-in";
      runnerId: string;
      runnerName: string;
      agent: string;
      provider?: string;
    }
  | {
      reason: "sign-in-expired";
      agent: string;
      provider?: string;
      // Why: The refused login is the provider's key and no plan login.
      key?: true;
      // Why: The workspace's own key failed, so an admin replaces it and not the requester.
      workspaceKey?: true;
    };

export type AgentSignInNeed = Extract<
  RunnerSetupNeed,
  { reason: "no-agent-account" | "sign-in-expired" }
>;

export class RunnerSetupRequired extends Error {
  override readonly name = "RunnerSetupRequired";
  constructor(readonly need: RunnerSetupNeed) {
    super(
      need.reason === "no-runner"
        ? "No issue VM is set up for this work"
        : need.reason === "sign-in-expired"
          ? need.key
            ? `${need.provider} refused the API key`
            : `${need.agent} sign-in was rejected by the provider`
          : `${need.agent} isn't signed in${need.reason === "agent-not-signed-in" ? ` on runner ${need.runnerName}` : ""}`,
    );
  }
}

export class AgentServiceError extends Error {
  override readonly name = "AgentServiceError";
}

const AGENT_SERVICE_ERROR =
  /^Internal error\b|\bAPI Error: (5\d\d|529)\b|\boverloaded_error\b|\bOverloaded\b|\bapi_error\b|\bmodel is at capacity\b/;

export function isAgentServiceError(message: string | undefined): boolean {
  return message !== undefined && AGENT_SERVICE_ERROR.test(message);
}

export function isTransient(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 3) return false;
  const {
    name,
    code,
    status,
    message,
    body,
    stderr,
    cause,
    retryAfterMs: retryAfter,
    rateLimitResetAt,
  } = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    message?: unknown;
    body?: unknown;
    stderr?: unknown;
    cause?: unknown;
    retryAfterMs?: unknown;
    rateLimitResetAt?: unknown;
  };
  if (isIssueSourceRateLimit(error)) return true;
  if (typeof name === "string" && TRANSIENT_ERROR_NAMES.has(name)) return true;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  if (isCodeHostError(error)) return code === "rate_limited" || code === "unavailable";
  if (typeof status === "number" && (status === 429 || (status >= 500 && status < 600)))
    return true;
  if (typeof stderr === "string" && isTransientGitError(stderr)) return true;
  if (depth === 0 && isHostDiskFull(error)) return true;
  if (depth === 0 && isTransientDatabaseError(error)) return true;
  if (
    name === "LinearHttpError" &&
    ((status === 403 &&
      (rateLimitedBody(body) ||
        typeof retryAfter === "number" ||
        typeof rateLimitResetAt === "number")) ||
      rateLimitedBody((body as { errors?: unknown } | null)?.errors))
  )
    return true;
  if (typeof message === "string" && /Linear GraphQL: RATELIMITED/i.test(message)) return true;
  if (message === "fetch failed" && cause === undefined) return true;
  if (error instanceof UserFacingError && cause instanceof RunnerUnavailableError) return false;
  return isTransient(cause, depth + 1);
}

/* Invariant: Only a call failed, such as a request that took too long, and the same call can work a moment later. */
export function isFailedCall(error: unknown): boolean {
  if (!isTransient(error)) return false;
  let current = error;
  for (let depth = 0; depth <= 3 && typeof current === "object" && current !== null; depth++) {
    const { name, cause } = current as { name?: unknown; cause?: unknown };
    if (typeof name === "string" && WORK_ERROR_NAMES.has(name)) return false;
    current = cause;
  }
  return true;
}

function rateLimitedBody(body: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof body === "string")
    return /\bRATELIMITED\b|\bsecondary rate limit\b|\brate limit exceeded\b|\brate limited\b/i.test(
      body,
    );
  if (typeof body !== "object" || body === null) return false;
  if (Array.isArray(body)) return body.some((entry) => rateLimitedBody(entry, depth + 1));
  const { message, type, code, errors, extensions } = body as Record<string, unknown>;
  return [message, type, code, errors, extensions].some((value) =>
    rateLimitedBody(value, depth + 1),
  );
}

export function transientRetryDelayMs(
  retry: number,
  error: unknown,
  baseMs = TRANSIENT_RETRY_BASE_MS,
): number {
  const retryAfter = retryAfterMs(error);
  if (retryAfter !== null) return Math.max(retryAfter, baseMs);
  return retryBackoffMs(retry, baseMs, TRANSIENT_RETRY_CAP_MS);
}

export function retryAfterMs(error: unknown): number | null {
  const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof retryAfter === "number" && Number.isSafeInteger(retryAfter) && retryAfter >= 0
    ? retryAfter
    : null;
}

export function retryNote(message: string, delayMs: number): string {
  const sentence = /[.!?]$/.test(message) ? message : `${message}.`;
  return `${sentence} Paws tries again in ${describeDelay(delayMs)}.`;
}

function describeDelay(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  return `${Math.round(ms / 60_000)} min`;
}
