import { FakeClock } from "../../src/core";
import * as data from "../../src/db";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

const clock = new FakeClock(Date.now());

export default {
  covers: ["src/db/recovery.ts"],
  summary:
    "A queued delegation whose start was cut off after creating its run starts again while the start job is still pending.",
  clock,
  agent: widgetAgent,
  async run(proof) {
    await proof.start();
    await proof.dispatch();
    const db = proof.store;
    const [item] = await data.listWorkItems(db);
    const [admission] = await db.run(data.listSchedulerAdmissionsSteps);
    if (!item || !admission) throw new Error("The delegation was not admitted");
    const [latest] = await db.run((q) => data.listWorkItemEventRowsSteps(q, item.id, 1));
    if (!latest) throw new Error("The queued item has no start event");
    clock.advance(Math.max(0, latest.at - clock.now()));
    const run = await data.insertRun(db, { itemId: item.id, now: clock.now() });
    await data.setCurrentRun(db, item.id, run.id);

    clock.advance(120_000);
    await proof.dispatch();
    const held = (await data.getRun(db, run.id))?.status;
    proof.expect("the pending start keeps its run through the grace period", held === "active", {
      held,
    });

    clock.advance(1);
    await proof.dispatch();
    const [next] = await db.run(data.listSchedulerAdmissionsSteps);
    const status = (await data.getRun(db, run.id))?.status;
    proof.expect(
      "one dispatch releases the run and admits a new start",
      status === "lost" && next?.status === "pending",
      { status, oldJob: admission.jobId, next },
    );
    if (status !== "lost") return;
    const started = await proof.waitFor("a fresh implement turn", () =>
      proof.launches.some(({ purpose }) => purpose === "implement"),
    );
    const currentRun = await proof.itemRunId();
    proof.expect(
      "the start uses a fresh run",
      started && currentRun !== null && currentRun !== run.id,
      { started, currentRun, oldRun: run.id },
    );
  },
} satisfies Proof;
