import { ulid } from "../core";
import {
  countHelperRunsSteps,
  emitJobReady,
  endHelperRunSteps,
  enqueueJobSteps,
  insertHelperRunSteps,
  latestHelperRunsSteps,
  lockPluginRowsSteps,
  pluginRowSteps,
  type Db,
  type Steps,
} from "../db";
import { helperStatus } from "../helper-models";
import type { HelperStart } from "../plugins";
import type { Owner } from "./own";

export const PLUGIN_HELPER_JOB = "plugins.helper";
const RUNS_A_DAY = 20;

/* Why: Each is a state that a person can act on. The words for it stand with the plugin's page. */
export type HelperStop =
  | "off"
  | "plugin_off"
  | "limit"
  | "daily_limit"
  | "time"
  | "tokens"
  | "invalid_answer"
  | "unavailable"
  | "interrupted"
  | "changed"
  | "failed";

const dayStart = (now: number) => new Date(now).setUTCHours(0, 0, 0, 0);

/* Invariant: The one way to start a run, for the plugin and for a person's second try, so both have the same limits.
 * A start that is refused is saved too, because the row's page says why nothing happens. */
export async function startHelperRun(
  store: Db,
  owner: Owner,
  at: Readonly<{ collection: string; scope: string; key: string }>,
): Promise<HelperStart> {
  const helpers = await helperStatus(store, owner.workspaceId);
  const { answer, queued } = await store.transaction(function* (q): Steps<{
    answer: HelperStart;
    queued?: true;
  }> {
    yield* lockPluginRowsSteps(q, owner.package);
    const row = yield* pluginRowSteps(q, owner, at);
    if (!row) throw new Error("The row for the helper is gone.");
    const now = Date.now();
    const last = (yield* latestHelperRunsSteps(q, [row.id])).get(row.id);
    if (last?.active && last.revision === row.revision)
      return { answer: last.state === "queued" ? "queued" : "running" };
    if (last)
      yield* endHelperRunSteps(q, last.id, {
        ...{ state: "stopped", reason: last.active ? "changed" : "interrupted", now },
      });
    const run = { ...owner, id: ulid(), rowId: row.id, revision: row.revision, createdAt: now };
    const refuse = function* (reason: HelperStop, refused: HelperStart) {
      yield* insertHelperRunSteps(q, { ...run, reason });
      return { answer: refused };
    };
    if (helpers === "limit") return yield* refuse("limit", "limit");
    if (helpers !== "ready") return yield* refuse("off", "off");
    if ((yield* countHelperRunsSteps(q, owner, dayStart(now))) >= RUNS_A_DAY)
      return yield* refuse("daily_limit", "limit");
    const jobId = yield* enqueueJobSteps(q, {
      queue: PLUGIN_HELPER_JOB,
      payload: { runId: run.id },
      maxAttempts: 1,
    });
    yield* insertHelperRunSteps(q, { ...run, jobId });
    return { answer: "queued", queued: true };
  });
  if (queued) emitJobReady(store);
  return answer;
}
