import {
  failedTestFiles,
  type CloseoutProgress,
  type SessionCommandResult,
} from "../closeout-spec";
import { moveCloseoutOutput, removeEvidenceFile, type EvidenceStorage } from "../evidence";
import { journalCaught } from "../journal";
import {
  appendCloseoutOutputSteps,
  closeoutProgressId,
  finishedStepOutputSteps,
  ensureCloseoutProgressSteps,
  finishCloseoutProgressSteps,
  getWorkItemSteps,
  getCloseoutProgressSteps,
  type CloseoutProgressRecord,
  saveCheckpointSteps,
  upsertCloseoutStepSteps,
  type Db,
} from "../db";

export function createDbCloseoutProgress(
  store: Db,
  itemId: string,
  now: () => number = Date.now,
  logs?: EvidenceStorage,
): CloseoutProgress {
  return {
    round: async (identity) => {
      const progress = await store.run((q) => getCloseoutProgressSteps(q, itemId, identity.head));
      const goesOn =
        progress?.id === closeoutProgressId(itemId, identity) &&
        (progress.decision === null || progress.decision === "running");
      return new Map(goesOn ? progress.steps.map((step) => [step.id, step]) : []);
    },
    previousFailedTests: async (identity) => {
      const progress = await store.run((q) => getCloseoutProgressSteps(q, itemId, identity.head));
      return new Map(
        progress?.id === closeoutProgressId(itemId, identity)
          ? progress.steps.flatMap(
              ({ id, attempt, state, exitCode, timedOut, failedTests: failures }) =>
                state === "failed" && exitCode === 1 && !timedOut && failures
                  ? [[id, { attempt, failures }]]
                  : [],
            )
          : [],
      );
    },
    begin: (identity) =>
      store.transaction(function* (q) {
        const checkpoint = (yield* getWorkItemSteps(q, itemId, true))?.checkpoint;
        yield* ensureCloseoutProgressSteps(q, itemId, identity, now(), true);
        if (checkpoint === undefined || checkpoint === null) return;
        if (identity.base.length === 0 || identity.head.length === 0) return;
        if (checkpoint.baseSha === identity.base && checkpoint.wipCommit === identity.head) return;
        yield* saveCheckpointSteps(q, itemId, {
          ...checkpoint,
          baseSha: identity.base,
          wipCommit: identity.head,
        });
      }),
    step: async (identity, step) => {
      const id = closeoutProgressId(itemId, identity);
      const dropped = await store.transaction((q) =>
        upsertCloseoutStepSteps(q, itemId, identity, step, now()),
      );
      if (!logs) return;
      try {
        if (dropped !== null) await removeEvidenceFile(store, logs, dropped);
        if (step.state === "pending" || step.state === "running") return;
        const row = await store.run((q) => finishedStepOutputSteps(q, id, step.id));
        if (row !== null) await moveCloseoutOutput(store, logs, row, now());
      } catch (error) {
        journalCaught(error, "closeout-progress.step.logs", itemId);
      }
    },
    output: (identity, stepId, stream, text, truncated) =>
      store.transaction((q) =>
        appendCloseoutOutputSteps(q, itemId, identity, stepId, stream, text, truncated, now()),
      ),
    finish: (identity, decision) =>
      store.transaction((q) => finishCloseoutProgressSteps(q, itemId, identity, decision, now())),
  };
}

const PUBLISH_ATTEMPTS = 3;
const UNSTORED = "Paws could not store this check's evidence in the object store.";

export function publishingCloseoutProgress(
  inner: CloseoutProgress,
  publish: (paths?: readonly string[]) => Promise<void>,
): CloseoutProgress & { settled(): Promise<void> } {
  let chain: Promise<void> = Promise.resolve();
  let failure: { error: unknown } | null = null;
  const queue = (action: () => unknown): Promise<void> => {
    chain = chain
      .then(async () => {
        await action();
      })
      .catch((error: unknown) => {
        failure ??= { error };
      });
    return chain;
  };
  const stored = async (paths?: readonly string[]): Promise<boolean> => {
    let last: unknown;
    for (let attempt = 0; attempt < PUBLISH_ATTEMPTS; attempt++) {
      try {
        await publish(paths);
        return true;
      } catch (error) {
        last = error;
      }
    }
    failure ??= { error: last };
    return false;
  };
  return {
    round: async (identity) => {
      await chain;
      return (await inner.round?.(identity)) ?? new Map();
    },
    previousFailedTests: inner.previousFailedTests,
    begin: (identity) => queue(() => inner.begin(identity)),
    step: (identity, step) =>
      queue(async () => {
        if (
          step.state !== "pending" &&
          step.state !== "running" &&
          (step.logPath !== null || step.evidencePath !== null) &&
          !(await stored([step.logPath, step.evidencePath].filter((path) => path !== null)))
        ) {
          await inner.step(identity, { ...step, state: "failed", detail: UNSTORED });
          return;
        }
        await inner.step(identity, step);
      }),
    output: (identity, stepId, stream, text, truncated) =>
      queue(() => inner.output(identity, stepId, stream, text, truncated)),
    finish: (identity, decision) =>
      queue(async () => {
        await inner.finish(identity, (await stored()) ? decision : "blocked");
      }),
    async settled() {
      await chain;
      if (failure !== null) throw failure.error;
    },
  };
}
export function sessionTestRetries(report: string, progress: CloseoutProgressRecord) {
  let entries: { id: string; status: string; result?: SessionCommandResult }[];
  try {
    const raw = JSON.parse(report)?.required;
    if (!Array.isArray(raw)) return [];
    entries = raw;
  } catch (error) {
    journalCaught(error, "closeout-progress.sessionTestRetries", progress.taskId);
    return [];
  }
  let remaining = 12_000;
  return progress.steps
    .flatMap((step) => {
      if (
        step.state !== "failed" ||
        step.exitCode !== 1 ||
        step.timedOut ||
        step.id.length > 200 ||
        step.failedTests?.total !== step.failedTests?.shown.length
      )
        return [];
      const result = entries.find(
        (entry) => entry?.id === step.id && entry.status === "failed",
      )?.result;
      const key = result?.testRetryKey;
      const files = failedTestFiles(step.failedTests?.shown ?? []);
      if (
        !key ||
        !/^[a-f0-9]{64}$/.test(key) ||
        !files ||
        result?.head !== progress.head ||
        !Bun.deepEquals(
          files,
          failedTestFiles(Array.isArray(result.failedTests) ? result.failedTests : []),
        )
      )
        return [];
      const retry = { id: step.id, key, attempt: step.attempt, files };
      remaining -= Buffer.byteLength(JSON.stringify(retry));
      return remaining >= 0 ? [retry] : [];
    })
    .slice(0, 20);
}
