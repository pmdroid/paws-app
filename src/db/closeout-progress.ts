import { storedRow } from "./stored-row";
import {
  CLOSEOUT_STEP_STATES,
  type CloseoutCheckCode,
  type CloseoutStepCause,
  type CloseoutStepKind,
  type CloseoutStepState,
} from "../core";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  min,
  ne,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { Q, Steps, Db } from "./db";
import { getWorkItemSteps, recordCloseoutResultSteps } from "./items";
import * as pgSchema from "./schema-pg";

export const CLOSEOUT_OUTPUT_CAP_BYTES = 64 * 1024;

export type CloseoutProgressIdentity = {
  taskId: string;
  base: string;
  head: string;
  policyDigest: string;
  policyPath: string | null;
  recheckDigest?: string;
};

export type CloseoutFailedTest = {
  file?: string;
  name?: string;
  message: string;
  kind: "failed" | "error" | "skipped-crash";
};

export type CloseoutFailedTests = { total: number; shown: CloseoutFailedTest[] };

export type CloseoutTestSelection = {
  mode: "full" | "selected";
  reasons: string[];
  selected: number;
  files?: number;
  total?: number;
  base: string;
  head?: string;
  selectedBy?: "graph" | "direct";
  exact?: true;
  targets?: string[];
};

export function closeoutSelectedFileCount(
  selection: CloseoutTestSelection | null | undefined,
): number | undefined {
  return selection?.files ?? (selection?.mode === "selected" ? selection.selected : undefined);
}

export type CloseoutStepWrite = {
  id: string;
  cause: CloseoutStepCause;
  kind: CloseoutStepKind;
  state: CloseoutStepState;
  command: string;
  detail: string | null;
  code?: CloseoutCheckCode | null;
  attempt: number;
  timeoutSeconds: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  exitCode: number | null;
  timedOut: boolean;
  timeoutReason: string | null;
  truncated: boolean;
  logPath: string | null;
  evidencePath: string | null;
  findings: string | null;
  findingSeverities?: readonly ("P0" | "P1" | "P2" | "P3")[] | null;
  findingLocations?: readonly (string | null)[] | null;
  ordinal: number;
  durationMs?: number | null;
  tokens?: number | null;
  failOn?: "P0" | "P1" | "P2" | "P3" | null;
  issueMatch?: import("../core").ReviewedMatch;
  preExisting?: readonly number[] | null;
  failedTests?: CloseoutFailedTests | null;
  testSelection?: CloseoutTestSelection | null;
};

export type CloseoutOutputPointer = { key: string; bytes: number; sha256: string };

export type CloseoutStepRecord = Omit<CloseoutStepWrite, "cause"> & {
  liveTail: string | null;
  liveAt: number | null;
  stdout: string;
  stderr: string;
  output?: CloseoutOutputPointer | null;
};

export type CloseoutProgressRecord = CloseoutProgressIdentity & {
  id: string;
  itemId: string;
  decision: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  steps: CloseoutStepRecord[];
};

type ProgressRow = typeof pgSchema.closeoutProgress.$inferSelect;
type StepRow = typeof pgSchema.closeoutStep.$inferSelect;

export function* stopRunningCloseoutSteps(
  q: Q,
  itemId: string,
  now: number,
  reason: string,
  only?: SQL,
) {
  const { closeoutProgress: progress, closeoutStep: step } = q.t;
  const rows = q.orm.select({ id: progress.id }).from(progress).where(eq(progress.itemId, itemId));
  yield* q.exec(
    q.orm
      .update(step)
      .set({
        state: "blocked",
        detail: `Stopped: ${reason}`,
        code: null,
        finishedAt: now,
        liveTail: null,
        liveAt: null,
      })
      .where(and(inArray(step.progressId, rows), eq(step.state, "running"), only)),
  );
}

export function* supersedeCloseoutProgressSteps(q: Q, itemId: string, now: number) {
  yield* stopRunningCloseoutSteps(q, itemId, now, "Closeout was superseded.");
  const { closeoutProgress: progress } = q.t;
  yield* q.exec(
    q.orm
      .update(progress)
      .set({ decision: "superseded", finishedAt: now })
      .where(
        and(eq(progress.itemId, itemId), isNull(progress.finishedAt), isNull(progress.decision)),
      ),
  );
}

type ExistingStep = Pick<
  StepRow,
  | "command"
  | "ordinal"
  | "attempt"
  | "state"
  | "startedAt"
  | "findings"
  | "truncated"
  | "durationMs"
  | "tokens"
  | "reviewFailOn"
  | "reviewPreExisting"
  | "outputKey"
>;

export async function ensureCloseoutProgress(
  store: Db,
  itemId: string,
  identity: CloseoutProgressIdentity,
  now: number,
  reset: boolean,
): Promise<string> {
  return store.transaction((q) => ensureCloseoutProgressSteps(q, itemId, identity, now, reset));
}

export function* ensureCloseoutProgressSteps(
  q: Q,
  itemId: string,
  identity: CloseoutProgressIdentity,
  now: number,
  reset: boolean,
) {
  const { closeoutProgress } = q.t;
  const id = progressKey(itemId, identity);
  if (reset)
    yield* stopRunningCloseoutSteps(
      q,
      itemId,
      now,
      "A new Closeout began.",
      ne(q.t.closeoutStep.progressId, id),
    );
  // Why: A step that the new plan leaves out keeps what it shows, but it isn't a result of this round.
  if (reset) yield* leavePreviousRoundSteps(q, id);
  yield* q.exec(
    q.orm
      .insert(closeoutProgress)
      .values({
        id,
        itemId,
        taskId: identity.taskId,
        base: identity.base,
        head: identity.head,
        policyDigest: identity.policyDigest,
        policyPath: identity.policyPath,
        recheckDigest: identity.recheckDigest ?? null,
        decision: null,
        startedAt: now,
        updatedAt: now,
        finishedAt: null,
      })
      .onConflictDoUpdate({
        target: closeoutProgress.id,
        set: {
          updatedAt: now,
          base: identity.base,
          policyPath: sql`COALESCE(${identity.policyPath}, ${closeoutProgress.policyPath})`,
          recheckDigest: sql`COALESCE(${identity.recheckDigest ?? null}, ${closeoutProgress.recheckDigest})`,
          ...(reset ? { decision: null, finishedAt: null } : {}),
        },
      }),
  );
  return id;
}

function* leavePreviousRoundSteps(q: Q, id: string) {
  const { closeoutProgress: progress, closeoutStep: step } = q.t;
  const ended = q.orm
    .select({ id: progress.id })
    .from(progress)
    .where(
      and(eq(progress.id, id), isNotNull(progress.decision), ne(progress.decision, "running")),
    );
  yield* q.exec(
    q.orm
      .update(step)
      .set({ evidencePath: null })
      .where(and(inArray(step.progressId, ended), ne(step.kind, "review"))),
  );
}

type StepState = CloseoutStepState;

const FINISHED_STATES: readonly StepState[] = [
  "passed",
  "failed",
  "blocked",
  "skipped",
  "exhausted",
];

/* Invariant: What a write may change within one attempt. An older attempt changes nothing, and a newer one is a start of
 * its own. Only a round and a retry start a finished attempt again. A result may replace a result, because Closeout
 * judges what a runner reported, and judges again once a person approved.
 */
export const CLOSEOUT_STEP_MOVES: readonly {
  cause: CloseoutStepCause;
  from: readonly StepState[];
  to: readonly StepState[];
}[] = [
  {
    cause: "round",
    from: CLOSEOUT_STEP_STATES,
    to: ["pending", "running", "skipped", "exhausted"],
  },
  { cause: "retry", from: CLOSEOUT_STEP_STATES, to: ["pending", "running"] },
  { cause: "progress", from: ["pending"], to: ["pending", "running"] },
  { cause: "progress", from: ["running"], to: ["running"] },
  { cause: "result", from: CLOSEOUT_STEP_STATES, to: FINISHED_STATES },
];

function mayWriteStep(
  existing: Pick<StepRow, "attempt" | "state">,
  step: Pick<CloseoutStepWrite, "cause" | "state">,
  attempt: number,
): boolean {
  if (attempt !== existing.attempt) return attempt > existing.attempt;
  return CLOSEOUT_STEP_MOVES.some(
    ({ cause, from, to }) =>
      cause === step.cause &&
      from.some((state) => state === existing.state) &&
      to.includes(step.state),
  );
}

export async function upsertCloseoutStep(
  store: Db,
  itemId: string,
  identity: CloseoutProgressIdentity,
  step: CloseoutStepWrite,
  now: number,
): Promise<void> {
  await store.transaction((q) => upsertCloseoutStepSteps(q, itemId, identity, step, now));
}

export function* upsertCloseoutStepSteps(
  q: Q,
  itemId: string,
  identity: CloseoutProgressIdentity,
  step: CloseoutStepWrite,
  now: number,
) {
  const result = step.state === "passed" || step.state === "failed";
  const item = result ? yield* getWorkItemSteps(q, itemId, true) : null;
  const { closeoutProgress, closeoutStep } = q.t;
  const progressId = progressKey(itemId, identity);
  yield* q.one(
    q.orm
      .select({ id: closeoutProgress.id })
      .from(closeoutProgress)
      .where(eq(closeoutProgress.id, progressId))
      .for("update"),
  );
  const key = and(eq(closeoutStep.progressId, progressId), eq(closeoutStep.stepId, step.id));
  const existing =
    (yield* q.one(
      q.orm
        .select({
          command: closeoutStep.command,
          ordinal: closeoutStep.ordinal,
          attempt: closeoutStep.attempt,
          state: closeoutStep.state,
          startedAt: closeoutStep.startedAt,
          finishedAt: closeoutStep.finishedAt,
          findings: closeoutStep.findings,
          truncated: closeoutStep.truncated,
          durationMs: closeoutStep.durationMs,
          tokens: closeoutStep.tokens,
          issueMatch: closeoutStep.issueMatch,
          reviewFailOn: closeoutStep.reviewFailOn,
          reviewPreExisting: closeoutStep.reviewPreExisting,
          outputKey: closeoutStep.outputKey,
        })
        .from(closeoutStep)
        .where(key)
        .for("update"),
    )) ?? null;
  const attempt = step.attempt > 0 ? step.attempt : (existing?.attempt ?? step.attempt);
  if (existing && !mayWriteStep(existing, step, attempt)) return null;
  yield* ensureCloseoutProgressSteps(q, itemId, identity, now, false);
  const clearOutput =
    existing !== null &&
    (step.state === "pending" ||
      (step.state === "running" && (existing.state !== "running" || attempt > existing.attempt)));
  const command = step.command.length > 0 ? step.command : (existing?.command ?? step.id);
  const ordinal = step.ordinal >= 0 ? step.ordinal : (existing?.ordinal ?? 0);
  const startedAt = startedAtFor(existing, step);
  const replay =
    result &&
    existing?.attempt === attempt &&
    (existing.state === "passed" || existing.state === "failed");
  const finishedAt = replay ? existing.finishedAt : step.finishedAt;
  if (item && !replay && finishedAt !== null)
    yield* recordCloseoutResultSteps(q, item, identity.head, finishedAt);
  // Why: What a result leaves out comes from its own attempt. An older attempt measured something else.
  const kept = existing?.attempt === attempt ? existing : null;
  const findings = findingsFor(kept, step);
  const rerun = step.state === "running" || step.state === "pending";
  const durationMs = step.durationMs ?? (rerun ? null : (kept?.durationMs ?? null));
  const tokens = step.tokens ?? (rerun ? null : (kept?.tokens ?? null));
  const truncated = clearOutput ? step.truncated : step.truncated || existing?.truncated === 1;
  const failOn = step.failOn ?? (rerun ? null : (kept?.reviewFailOn ?? null));
  const preExisting =
    step.preExisting != null
      ? JSON.stringify(step.preExisting)
      : rerun
        ? null
        : (kept?.reviewPreExisting ?? null);
  const values = {
    kind: step.kind,
    state: step.state,
    command,
    detail: step.detail,
    code: step.code ?? null,
    attempt,
    timeoutSeconds: step.timeoutSeconds,
    startedAt,
    finishedAt,
    exitCode: step.exitCode,
    timedOut: step.timedOut ? 1 : 0,
    timeoutReason: step.timeoutReason,
    truncated: truncated ? 1 : 0,
    logPath: step.logPath,
    evidencePath: step.evidencePath,
    findings,
    ordinal,
    durationMs,
    tokens,
    reviewFailOn: failOn,
    issueMatch: step.issueMatch ?? (rerun ? null : (kept?.issueMatch ?? null)),
    reviewPreExisting: preExisting,
    failedTests: step.failedTests ?? null,
    testSelection: step.testSelection ?? null,
    ...(!rerun || clearOutput ? { liveTail: null, liveAt: null } : {}),
  };
  yield* q.exec(
    q.orm
      .insert(closeoutStep)
      .values({ progressId, stepId: step.id, ...values, stdout: "", stderr: "" })
      .onConflictDoUpdate({
        target: [closeoutStep.progressId, closeoutStep.stepId],
        set: values,
      }),
  );
  if (!clearOutput) return null;
  yield* q.exec(
    q.orm
      .update(closeoutStep)
      .set({ stdout: "", stderr: "", ...NO_POINTER })
      .where(key),
  );
  return existing.outputKey;
}

const NO_POINTER = { outputKey: null, outputBytes: null, outputSha256: null };

function startedAtFor(existing: ExistingStep | null, step: CloseoutStepWrite): number | null {
  if (step.state === "pending") return null;
  if (
    existing?.state === "running" &&
    !(step.attempt > existing.attempt && step.startedAt !== null)
  )
    return existing.startedAt ?? step.startedAt;
  if (step.state === "running") return step.startedAt;
  return step.startedAt ?? existing?.startedAt ?? null;
}

function findingsFor(existing: ExistingStep | null, step: CloseoutStepWrite): string | null {
  /* Invariant: Store typed review evidence in the existing text column, atomically with the step.
   * mapStep restores the display text for existing consumers. This is never an approval.
   */
  if (step.findingSeverities !== undefined)
    return JSON.stringify({
      reviewSnapshot: 1,
      attempt: step.attempt > 0 ? step.attempt : (existing?.attempt ?? step.attempt),
      text: step.findings,
      severities: step.findingSeverities,
      ...(step.findingLocations ? { locations: step.findingLocations } : {}),
    });
  if (step.kind === "review" && step.attempt > (existing?.attempt ?? 0)) return step.findings;
  if (step.findings !== null) return step.findings;
  if (step.state === "running" && existing?.state !== "running") return null;
  return existing?.findings ?? null;
}

export async function appendCloseoutOutput(
  store: Db,
  itemId: string,
  identity: CloseoutProgressIdentity,
  stepId: string,
  stream: "stdout" | "stderr",
  text: string,
  truncated: boolean,
  now: number,
): Promise<void> {
  await store.transaction((q) =>
    appendCloseoutOutputSteps(q, itemId, identity, stepId, stream, text, truncated, now),
  );
}

export function* appendCloseoutOutputSteps(
  q: Q,
  itemId: string,
  identity: CloseoutProgressIdentity,
  stepId: string,
  stream: "stdout" | "stderr",
  text: string,
  truncated: boolean,
  now: number,
) {
  const { closeoutProgress, closeoutStep } = q.t;
  const progressId = progressKey(itemId, identity);
  const key = and(eq(closeoutStep.progressId, progressId), eq(closeoutStep.stepId, stepId));
  const row = yield* q.one(
    q.orm
      .select({
        stdout: closeoutStep.stdout,
        stderr: closeoutStep.stderr,
        outputKey: closeoutStep.outputKey,
      })
      .from(closeoutStep)
      .where(and(key, eq(closeoutStep.state, "running")))
      .for("update"),
  );
  if (row === undefined || row.outputKey !== null) return;
  const column = stream === "stderr" ? "stderr" : "stdout";
  const appended = bound(row[column], text);
  yield* q.exec(
    q.orm
      .update(closeoutStep)
      .set({
        [column]: appended.text,
        ...(appended.truncated || truncated ? { truncated: 1 } : {}),
      })
      .where(key),
  );
  yield* q.exec(
    q.orm
      .update(closeoutProgress)
      .set({ updatedAt: now })
      .where(eq(closeoutProgress.id, progressId)),
  );
}

export async function finishCloseoutProgress(
  store: Db,
  itemId: string,
  identity: CloseoutProgressIdentity,
  decision: string,
  now: number,
): Promise<void> {
  await store.transaction((q) => finishCloseoutProgressSteps(q, itemId, identity, decision, now));
}

export function* finishCloseoutProgressSteps(
  q: Q,
  itemId: string,
  identity: CloseoutProgressIdentity,
  decision: string,
  now: number,
) {
  const { closeoutProgress, mergeCarriedAccept, workItem } = q.t;
  const revokesAcceptance = decision === "rejected" || decision === "exhausted";
  if (revokesAcceptance)
    yield* q.one(
      q.orm.select({ id: workItem.id }).from(workItem).where(eq(workItem.id, itemId)).for("update"),
    );
  const id = yield* ensureCloseoutProgressSteps(q, itemId, identity, now, false);
  yield* q.exec(
    q.orm
      .update(closeoutProgress)
      .set({ decision, finishedAt: now, updatedAt: now })
      .where(eq(closeoutProgress.id, id)),
  );
  if (revokesAcceptance) {
    const carried = q.orm
      .select({ acceptedHead: mergeCarriedAccept.acceptedHead })
      .from(mergeCarriedAccept)
      .where(
        and(eq(mergeCarriedAccept.itemId, itemId), eq(mergeCarriedAccept.head, identity.head)),
      );
    yield* q.exec(
      q.orm
        .update(workItem)
        .set({ acceptedHead: null })
        .where(
          and(
            eq(workItem.id, itemId),
            or(
              eq(workItem.acceptedHead, identity.head),
              sql`${workItem.acceptedHead} = (${carried})`,
            ),
          ),
        ),
    );
  }
}

function latestOf(q: Q, itemId: string, head?: string) {
  const { closeoutProgress } = q.t;
  return {
    where:
      head === undefined
        ? eq(closeoutProgress.itemId, itemId)
        : and(eq(closeoutProgress.itemId, itemId), eq(closeoutProgress.head, head)),
    order: [desc(closeoutProgress.updatedAt), desc(closeoutProgress.id)],
  };
}

export function* latestCloseoutIdentitySteps(q: Q, itemId: string) {
  const { closeoutProgress } = q.t;
  const latest = latestOf(q, itemId);
  const row = yield* q.one(
    q.orm
      .select({ head: closeoutProgress.head, policyDigest: closeoutProgress.policyDigest })
      .from(closeoutProgress)
      .where(latest.where)
      .orderBy(...latest.order)
      .limit(1),
  );
  return row ?? null;
}

export async function closeoutPolicyDigests(
  store: Db,
  itemId: string,
  head: string,
): Promise<{ digest: string; recheck: string | null; decision: string | null } | null> {
  return store.run((q) => closeoutPolicyDigestsSteps(q, itemId, head));
}

export function* closeoutPolicyDigestsSteps(q: Q, itemId: string, head: string) {
  const { closeoutProgress } = q.t;
  const latest = latestOf(q, itemId, head);
  const row = yield* q.one(
    q.orm
      .select({
        digest: closeoutProgress.policyDigest,
        recheck: closeoutProgress.recheckDigest,
        decision: closeoutProgress.decision,
      })
      .from(closeoutProgress)
      .where(and(latest.where, sql`${closeoutProgress.decision} IS DISTINCT FROM 'superseded'`))
      .orderBy(...latest.order)
      .limit(1),
  );
  return row ?? null;
}

export type AcceptedCloseoutReviews = {
  taskId: string;
  head: string;
  reviews: Array<Pick<CloseoutStepRecord, "id" | "attempt" | "failOn" | "preExisting">>;
};

export function* acceptedCloseoutReviewsSteps(
  q: Q,
  itemId: string,
  head: string | null,
): Steps<AcceptedCloseoutReviews | null> {
  const { closeoutProgress } = q.t;
  const latest = latestOf(q, itemId);
  const onHead = head === null ? [] : [sql`${closeoutProgress.head} = ${head} DESC`];
  const run = yield* q.one(
    q.orm
      .select({
        id: closeoutProgress.id,
        taskId: closeoutProgress.taskId,
        head: closeoutProgress.head,
        decision: closeoutProgress.decision,
      })
      .from(closeoutProgress)
      .where(and(latest.where, sql`${closeoutProgress.decision} IS DISTINCT FROM 'superseded'`))
      .orderBy(...onHead, ...latest.order)
      .limit(1),
  );
  if (run === undefined || run.decision !== "accepted") return null;
  return { taskId: run.taskId, head: run.head, reviews: yield* reviewStepsSteps(q, run.id) };
}

function* reviewStepsSteps(q: Q, progressId: string): Steps<AcceptedCloseoutReviews["reviews"]> {
  const { closeoutStep } = q.t;
  const steps = yield* q.all(
    q.orm
      .select({
        id: closeoutStep.stepId,
        attempt: closeoutStep.attempt,
        failOn: closeoutStep.reviewFailOn,
        preExisting: closeoutStep.reviewPreExisting,
      })
      .from(closeoutStep)
      .where(and(eq(closeoutStep.progressId, progressId), eq(closeoutStep.kind, "review")))
      .orderBy(closeoutStep.ordinal, closeoutStep.stepId),
  );
  return steps.map((step) => ({
    id: step.id,
    attempt: step.attempt,
    failOn: step.failOn as CloseoutStepRecord["failOn"],
    preExisting: indexes(step.preExisting),
  }));
}

export function* closeoutHeadsStartedSteps(q: Q, itemId: string) {
  const { closeoutProgress } = q.t;
  const rows = yield* q.all(
    q.orm
      .select({ head: closeoutProgress.head, startedAt: min(closeoutProgress.startedAt) })
      .from(closeoutProgress)
      .where(eq(closeoutProgress.itemId, itemId))
      .groupBy(closeoutProgress.head),
  );
  return new Map(rows.map((row) => [row.head, row.startedAt!]));
}

export async function getCloseoutProgress(
  store: Db,
  itemId: string,
  head: string,
): Promise<CloseoutProgressRecord | null> {
  return store.run((q) => getCloseoutProgressSteps(q, itemId, head));
}

export function* getCloseoutProgressSteps(q: Q, itemId: string, head?: string) {
  const { closeoutProgress, closeoutStep } = q.t;
  const latest = latestOf(q, itemId, head);
  const run = yield* q.one(
    q.orm
      .select()
      .from(closeoutProgress)
      .where(
        head === undefined ? and(latest.where, isNotNull(closeoutProgress.decision)) : latest.where,
      )
      .orderBy(...latest.order)
      .limit(1),
  );
  if (run === undefined) return null;
  const steps = yield* q.all(
    q.orm
      .select()
      .from(closeoutStep)
      .where(eq(closeoutStep.progressId, run.id))
      .orderBy(closeoutStep.ordinal, closeoutStep.stepId),
  );
  return progressRecord(run, steps);
}

export function* activeCloseoutChecksSteps(q: Q, itemId: string) {
  const { closeoutProgress, closeoutStep: step } = q.t;
  const latest = latestOf(q, itemId);
  const run = yield* q.one(
    q.orm
      .select({ id: closeoutProgress.id })
      .from(closeoutProgress)
      .where(and(latest.where, isNull(closeoutProgress.finishedAt)))
      .orderBy(...latest.order)
      .limit(1),
  );
  if (!run) return [];
  return yield* q.all(
    q.orm
      .select({
        id: step.stepId,
        attempt: step.attempt,
        state: step.state,
        startedAt: step.startedAt,
        testSelection: step.testSelection,
      })
      .from(step)
      .where(eq(step.progressId, run.id))
      .orderBy(step.ordinal, step.stepId),
  );
}

export async function listCloseoutProgress(store: Db): Promise<CloseoutProgressRecord[]> {
  return store.run((q) => listCloseoutProgressSteps(q));
}

export function* listCloseoutProgressSteps(q: Q, itemIds?: readonly string[]) {
  if (itemIds?.length === 0) return [];
  const { closeoutProgress, closeoutStep } = q.t;
  const runs = yield* q.all(
    q.orm
      .select()
      .from(closeoutProgress)
      .where(itemIds === undefined ? undefined : inArray(closeoutProgress.itemId, [...itemIds]))
      .orderBy(closeoutProgress.updatedAt, closeoutProgress.id),
  );
  if (itemIds !== undefined && runs.length === 0) return [];
  const steps = yield* q.all(
    q.orm
      .select()
      .from(closeoutStep)
      .where(
        itemIds === undefined
          ? undefined
          : inArray(
              closeoutStep.progressId,
              runs.map((run) => run.id),
            ),
      )
      .orderBy(closeoutStep.ordinal, closeoutStep.stepId),
  );
  return runs.map((run) =>
    progressRecord(
      run,
      steps.filter((step) => step.progressId === run.id),
    ),
  );
}

export type CloseoutProgressState = Pick<
  CloseoutProgressRecord,
  "id" | "itemId" | "head" | "policyDigest" | "decision" | "updatedAt" | "finishedAt"
> & { steps: Pick<CloseoutStepRecord, "state">[] };

export function* listCloseoutProgressStatesSteps(q: Q): Steps<CloseoutProgressState[]> {
  const { closeoutProgress, closeoutStep } = q.t;
  const runs = yield* q.all(
    q.orm
      .select({
        id: closeoutProgress.id,
        itemId: closeoutProgress.itemId,
        head: closeoutProgress.head,
        policyDigest: closeoutProgress.policyDigest,
        decision: closeoutProgress.decision,
        updatedAt: closeoutProgress.updatedAt,
        finishedAt: closeoutProgress.finishedAt,
      })
      .from(closeoutProgress)
      .orderBy(closeoutProgress.updatedAt, closeoutProgress.id),
  );
  const steps = new Map<string, Pick<CloseoutStepRecord, "state">[]>();
  for (const step of yield* q.all(
    q.orm
      .select({ progressId: closeoutStep.progressId, state: closeoutStep.state })
      .from(closeoutStep)
      .orderBy(closeoutStep.ordinal, closeoutStep.stepId),
  ))
    steps.set(step.progressId, [
      ...(steps.get(step.progressId) ?? []),
      { state: storedRow(closeoutStep, step, step.progressId, ["state"]).state },
    ]);
  return runs.map((run) => ({ ...run, steps: steps.get(run.id) ?? [] }));
}

export function* latestCloseoutDecisionsSteps(
  q: Q,
  itemIds: readonly string[],
): Steps<Map<string, string | null>> {
  const { closeoutProgress } = q.t;
  if (itemIds.length === 0) return new Map();
  const rows = yield* q.all(
    q.orm
      .select({
        itemId: closeoutProgress.itemId,
        head: closeoutProgress.head,
        decision: closeoutProgress.decision,
      })
      .from(closeoutProgress)
      .where(inArray(closeoutProgress.itemId, [...itemIds]))
      .orderBy(closeoutProgress.updatedAt, closeoutProgress.id),
  );
  return new Map(rows.map((row) => [`${row.itemId} ${row.head}`, row.decision]));
}

function progressRecord(run: ProgressRow, steps: StepRow[]): CloseoutProgressRecord {
  return {
    id: run.id,
    itemId: run.itemId,
    taskId: run.taskId,
    base: run.base,
    head: run.head,
    policyDigest: run.policyDigest,
    policyPath: run.policyPath,
    decision: run.decision,
    startedAt: run.startedAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt,
    steps: steps.map(mapStep),
  };
}

function mapStep(row: StepRow): CloseoutStepRecord {
  storedRow(pgSchema.closeoutStep, row, `${row.progressId} ${row.stepId}`);
  return {
    id: row.stepId,
    kind: row.kind,
    state: row.state,
    command: row.command,
    detail: row.detail,
    code: row.code,
    attempt: row.attempt,
    timeoutSeconds: row.timeoutSeconds,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    exitCode: row.exitCode,
    timedOut: row.timedOut === 1,
    timeoutReason: row.timeoutReason,
    truncated: row.truncated === 1,
    logPath: row.logPath,
    evidencePath: row.evidencePath,
    ...reviewSnapshot(row),
    ordinal: row.ordinal,
    durationMs: row.durationMs,
    tokens: row.tokens,
    failOn: row.reviewFailOn as CloseoutStepRecord["failOn"],
    ...(row.issueMatch ? { issueMatch: row.issueMatch } : {}),
    preExisting: indexes(row.reviewPreExisting),
    ...(row.failedTests != null ? { failedTests: row.failedTests as CloseoutFailedTests } : {}),
    ...(row.testSelection != null
      ? { testSelection: row.testSelection as CloseoutTestSelection }
      : {}),
    stdout: row.stdout,
    stderr: row.stderr,
    liveTail: row.liveTail,
    liveAt: row.liveAt,
    output: pointerOf(row),
  };
}

export function pointerOf(row: {
  outputKey: string | null;
  outputBytes: number | null;
  outputSha256: string | null;
}): CloseoutOutputPointer | null {
  return row.outputKey === null
    ? null
    : { key: row.outputKey, bytes: row.outputBytes ?? 0, sha256: row.outputSha256 ?? "" };
}

function reviewSnapshot(
  row: Pick<StepRow, "kind" | "attempt" | "findings">,
): Pick<CloseoutStepRecord, "findings" | "findingSeverities" | "findingLocations"> {
  if (row.kind !== "review") return { findings: row.findings };
  if (row.findings?.startsWith("{")) {
    try {
      const value = JSON.parse(row.findings) as Record<string, unknown> | null;
      if (
        value?.reviewSnapshot === 1 &&
        value.attempt === row.attempt &&
        (value.text === null || typeof value.text === "string") &&
        (value.severities === null || Array.isArray(value.severities))
      )
        return {
          findings: value.text,
          findingSeverities:
            Array.isArray(value.severities) &&
            value.severities.every((s) => ["P0", "P1", "P2", "P3"].includes(s))
              ? value.severities
              : null,
          findingLocations:
            Array.isArray(value.locations) &&
            value.locations.length === (value.severities as unknown[] | null)?.length &&
            value.locations.every((l) => l === null || typeof l === "string")
              ? value.locations
              : null,
        };
    } catch {
      return { findings: null, findingSeverities: null };
    }
    return { findings: null, findingSeverities: null };
  }
  return { findings: null, findingSeverities: null };
}

function indexes(value: string | null): number[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((entry): entry is number => Number.isInteger(entry) && entry >= 0);
  } catch {
    return null;
  }
}

export function closeoutProgressId(itemId: string, identity: CloseoutProgressIdentity): string {
  return progressKey(itemId, identity);
}

function progressKey(itemId: string, identity: CloseoutProgressIdentity): string {
  return [itemId, identity.taskId, identity.base, identity.head, identity.policyDigest].join("\n");
}

function bound(current: string, chunk: string): { text: string; truncated: boolean } {
  if (chunk.length === 0) return { text: current, truncated: false };
  const room = CLOSEOUT_OUTPUT_CAP_BYTES - Buffer.byteLength(current);
  if (room <= 0) return { text: current, truncated: true };
  if (Buffer.byteLength(chunk) <= room) return { text: current + chunk, truncated: false };
  return { text: current + clipUtf8(chunk, room), truncated: true };
}

function clipUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0) {
    const byte = bytes.at(end);
    if (byte === undefined || (byte & 0xc0) !== 0x80) break;
    end -= 1;
  }
  return bytes.subarray(0, end).toString("utf8");
}

export function* failedCloseoutReviewsSteps(
  q: Q,
  itemId: string,
): Steps<AcceptedCloseoutReviews | null> {
  const { closeoutProgress, closeoutStep } = q.t;
  const run = yield* q.one(
    q.orm
      .select({
        id: closeoutProgress.id,
        taskId: closeoutProgress.taskId,
        head: closeoutProgress.head,
      })
      .from(closeoutProgress)
      .where(and(eq(closeoutProgress.itemId, itemId), isNotNull(closeoutProgress.decision)))
      .orderBy(desc(closeoutProgress.updatedAt), desc(closeoutProgress.id))
      .limit(1),
  );
  if (run === undefined) return null;
  const steps = yield* q.all(
    q.orm
      .select({
        id: closeoutStep.stepId,
        attempt: closeoutStep.attempt,
        failOn: closeoutStep.reviewFailOn,
        preExisting: closeoutStep.reviewPreExisting,
      })
      .from(closeoutStep)
      .where(
        and(
          eq(closeoutStep.progressId, run.id),
          eq(closeoutStep.kind, "review"),
          inArray(closeoutStep.state, ["failed", "exhausted"]),
        ),
      )
      .orderBy(closeoutStep.ordinal, closeoutStep.stepId),
  );
  const reviews = steps.map((step) => ({
    id: step.id,
    attempt: step.attempt,
    failOn: step.failOn as NonNullable<CloseoutStepWrite["failOn"]> | null,
    preExisting: indexes(step.preExisting),
  }));
  return { taskId: run.taskId, head: run.head, reviews };
}

export type RunnerCloseoutStep =
  | { type: "started"; head: string; id: string; kind: string; command: string; attempt: number }
  | { type: "output"; head: string; id: string; kind: string; attempt: number; tail: string }
  | {
      type: "finished";
      head: string;
      id: string;
      kind: string;
      command: string;
      attempt: number;
      state: "passed" | "failed" | "exhausted" | "cancelled";
      exitCode: number | null;
      timedOut: boolean;
      durationMs: number;
      failedTests?: CloseoutFailedTests;
      testSelection?: CloseoutTestSelection;
    };

export function* applyRunnerCloseoutStepSteps(
  q: Q,
  itemId: string,
  head: string,
  step: RunnerCloseoutStep,
  now: number,
) {
  if (step.kind !== "setup" && step.kind !== "command") return;
  const { closeoutProgress, closeoutStep } = q.t;
  const open = yield* q.one(
    q.orm
      .select({ id: closeoutProgress.id })
      .from(closeoutProgress)
      .where(
        and(
          eq(closeoutProgress.itemId, itemId),
          eq(closeoutProgress.head, head),
          isNull(closeoutProgress.decision),
        ),
      )
      .orderBy(desc(closeoutProgress.updatedAt), desc(closeoutProgress.id))
      .limit(1),
  );
  if (open === undefined) return;
  const ended = step.type === "finished" ? step.state : null;
  if (ended === "cancelled") {
    yield* stopRunningCloseoutSteps(
      q,
      itemId,
      now,
      "The runner cancelled the command.",
      and(
        eq(closeoutStep.progressId, open.id),
        eq(closeoutStep.stepId, step.id),
        eq(closeoutStep.attempt, step.attempt),
      ),
    );
    return;
  }
  if (step.type === "output") {
    yield* q.exec(
      q.orm
        .update(closeoutStep)
        .set({ liveTail: step.tail, liveAt: now })
        .where(
          and(
            eq(closeoutStep.progressId, open.id),
            eq(closeoutStep.stepId, step.id),
            eq(closeoutStep.attempt, step.attempt),
            eq(closeoutStep.state, "running"),
          ),
        ),
    );
    return;
  }
  const item =
    ended === "passed" || ended === "failed" ? yield* getWorkItemSteps(q, itemId, true) : null;
  const last = yield* q.one(
    q.orm
      .select({ ordinal: max(closeoutStep.ordinal) })
      .from(closeoutStep)
      .where(eq(closeoutStep.progressId, open.id)),
  );
  const values =
    step.type === "started" || ended === null
      ? {
          state: "running" as const,
          attempt: step.attempt,
          startedAt: now,
          finishedAt: null,
          exitCode: null,
          timedOut: 0,
          durationMs: null,
          detail: null,
          code: null,
          failedTests: null,
          testSelection: null,
        }
      : {
          state: ended,
          finishedAt: now,
          exitCode: step.exitCode,
          timedOut: step.timedOut ? 1 : 0,
          durationMs: step.durationMs,
          failedTests: step.failedTests ?? null,
          testSelection: step.testSelection ?? null,
        };
  const applied = yield* q.one(
    q.orm
      .insert(closeoutStep)
      .values({
        progressId: open.id,
        stepId: step.id,
        kind: step.kind,
        command: step.command.length > 0 ? step.command : step.id,
        ordinal: (last?.ordinal ?? -1) + 1,
        startedAt: step.type === "finished" ? now - step.durationMs : now,
        ...values,
        attempt: step.attempt,
      })
      .onConflictDoUpdate({
        target: [closeoutStep.progressId, closeoutStep.stepId],
        set: { ...values, liveTail: null, liveAt: null },
        setWhere: or(
          lt(closeoutStep.attempt, step.attempt),
          and(
            eq(closeoutStep.attempt, step.attempt),
            inArray(
              closeoutStep.state,
              step.type === "started" ? ["pending"] : ["pending", "running"],
            ),
          ),
        ),
      })
      .returning({ id: closeoutStep.stepId }),
  );
  if (!applied) return;
  if (item) yield* recordCloseoutResultSteps(q, item, head, now);
  yield* q.exec(
    q.orm.update(closeoutProgress).set({ updatedAt: now }).where(eq(closeoutProgress.id, open.id)),
  );
  return true;
}
