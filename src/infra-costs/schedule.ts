import { enqueueJobOnce, reenqueueJob, type Db, type JobLoop } from "../db";
import { DAY_MS, writeInfraCostDay } from "./ledger";

const INFRA_COST_JOB = "infra-costs.daily";
const HALF_HOUR_MS = 30 * 60_000;
const LOOKBACK_DAYS = 35;

const midnight = (at: number) => Math.floor(at / DAY_MS) * DAY_MS;

async function enqueueDailyCostJob(store: Db, now: number) {
  const today = midnight(now);
  const cutoff = today + HALF_HOUR_MS;
  const runAt = now <= cutoff ? cutoff : cutoff + DAY_MS;
  const day = midnight(runAt) - DAY_MS;
  await enqueueJobOnce(store, {
    queue: INFRA_COST_JOB,
    jobKey: `${INFRA_COST_JOB}:${day}`,
    payload: { day },
    now,
    runAt,
  });
}

export async function registerInfraCosts(
  store: Db,
  jobs: Pick<JobLoop, "register">,
  now = Date.now,
) {
  jobs.register(INFRA_COST_JOB, async (job) => {
    const at = now();
    const day = (job.payload as { day?: number }).day;
    if (day !== undefined) {
      await enqueueDailyCostJob(store, at + 1);
      await writeInfraCostDay(store, day);
      return;
    }
    const today = midnight(at);
    for (let offset = LOOKBACK_DAYS; offset >= 1; offset--) {
      await writeInfraCostDay(store, today - offset * DAY_MS, true);
    }
  });
  const at = now();
  await enqueueDailyCostJob(store, at);
  await reenqueueJob(store, { queue: INFRA_COST_JOB, jobKey: "infra-costs.backfill", now: at });
}
