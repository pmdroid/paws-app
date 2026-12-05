import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import {
  claimNextJob,
  getWorkItem,
  getWorkItemRepositorySteps,
  insertRun,
  openRunnerWorkCommandSteps,
  listItemHolds,
  listRunnerOverview,
  recordRunnerRepositories,
  schedulerRunnerSlots,
} from "../../src/db";
import { createRunnerPlacement, itemRunnerVerdictsSteps } from "../../src/runner-placement";
import { JOB_KIND } from "../../src/core";
import { workspaceWithRunners, REPOSITORY, NOW } from "../runner-slot-fixture";
import { recordPlacementRace } from "../../src/scheduler";
import { createRunnerWork } from "../../src/runner-work";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/scheduler/scheduler.ts",
    "src/scheduler/waits.ts",
    "src/runner-placement/fit.ts",
    "src/runner-placement/placement.ts",
    "src/runner-placement/session.ts",
    "src/runner-placement/eligible.ts",
    "src/db/runner-capacity.ts",
    "src/runner-work/control.ts",
  ],
  summary:
    "Two items can start on a two-slot runner during Closeout checks. The third waits until another runner allows its repository.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, pass, workspace } = await workspaceWithRunners(db);
    await queue("stopped");
    await seed(db, (q) =>
      q.orm
        .update(q.t.linearSession)
        .set({ stoppedAt: NOW })
        .where(eq(q.t.linearSession.sessionId, "session-stopped")),
    );
    proof.expect(
      "unavailable authority returns an item verdict without aborting admission",
      (await db.run((q) =>
        itemRunnerVerdictsSteps(q, db, { itemId: "stopped", agent: "claude", now: NOW }),
      )) === null,
    );
    const goldbox = await pair("goldbox", 6, ["other/repo"]);
    for (const id of ["a", "b", "c"]) await queue(id);
    proof.expect("a repository refused everywhere stays queued", (await pass()).length === 0);
    proof.expect(
      "no refused start can be claimed",
      (await claimNextJob(db, { now: NOW, queues: [JOB_KIND.start] })) === null,
    );
    const agentbox = await pair("agentbox", 2, [REPOSITORY]);
    const checking = await insertRun(db, { itemId: "stopped", now: NOW, status: "active" });
    const check = { runnerId: agentbox, runId: checking.id, generation: 1 };
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runnerWork).values({
          ...check,
          workspaceId: workspace.id,
          runnerFence: 0,
          commandId: "checking",
          leaseUntil: NOW + 60_000,
        }),
      (q) =>
        q.orm.insert(q.t.runnerCommand).values({
          ...check,
          id: "checking",
          kind: "check",
          envelope: {},
          expiresAt: NOW + 60_000,
        }),
    );
    const admitted = await pass();
    proof.expect("only two items are admitted", admitted.length === 2, admitted);
    proof.expect(
      "each admitted item reserves only the runner that accepts it",
      (await schedulerRunnerSlots(db, NOW)).length === 2 &&
        (await schedulerRunnerSlots(db, NOW)).every((slot) => slot.runnerId === agentbox),
    );
    const claims = [];
    for (let i = 0; i < 2; i++)
      claims.push(
        await claimNextJob(db, {
          workerId: `proof-${i}`,
          now: NOW,
          leaseMs: 60_000,
          queues: [JOB_KIND.start],
        }),
      );
    proof.expect(
      "only admitted starts can be claimed",
      claims.every(Boolean) &&
        (await claimNextJob(db, { now: NOW, queues: [JOB_KIND.start] })) === null,
    );
    proof.expect(
      "the wait reason names the rejected host",
      (await listItemHolds(db))
        .find((hold) => hold.itemId === "c")
        ?.blockers[0]?.includes("goldbox: repository not allowed in the runner's host config") ===
        true,
    );
    proof.expect(
      "the third item remains queued",
      (await getWorkItem(db, "c"))?.state === "queued",
      (await getWorkItem(db, "c"))?.state,
    );
    const run = await insertRun(db, { itemId: "a", now: NOW, status: "active" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ currentRunId: run.id }).where(eq(q.t.workItem.id, "a")),
    );
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32),
      now: () => NOW,
    });
    const repository = (await db.run((q) => getWorkItemRepositorySteps(q, "a")))!;
    proof.expect(
      "an admitted start is still queued before assignment",
      (await getWorkItem(db, "a"))?.state === "queued",
    );
    const placement = createRunnerPlacement({ store: db, now: () => NOW });
    const profile = { agent: "claude" as const, model: null };
    const [chosen] = await placement.candidates({
      itemId: "a",
      role: "implementer",
      purpose: "work",
      profile,
    });
    proof.expect("placement chooses the admitted runner", chosen?.id === agentbox);
    await db.transaction((q) =>
      work.assignSteps(
        q,
        {
          type: "run",
          id: "assignment-a",
          runnerId: agentbox,
          workspaceId: workspace.id,
          runId: run.id,
          itemId: "a",
          generation: 1,
          issuedAt: NOW,
          expiresAt: NOW + 60_000,
          profile,
          ...(chosen?.account?.named
            ? {
                account: {
                  accountId: chosen.account.accountId,
                  bindingId: chosen.account.bindingId,
                },
              }
            : {}),
          repository: { ...repository, baseSha: "a".repeat(40) },
          prompt: "Implement",
        },
        true,
        function* (tx) {
          yield* placement.startedSteps(tx, {
            commandId: "assignment-a",
            runnerId: agentbox,
            itemId: "a",
            runId: run.id,
            profile,
            ...(chosen?.account ? { account: chosen.account } : {}),
            role: "implementer",
            purpose: "work",
            startedAt: NOW,
          });
        },
      ),
    );
    proof.expect(
      "assignment commits the run command, lease and running state",
      (await getWorkItem(db, "a"))?.state === "running" &&
        (await db.run((q) => openRunnerWorkCommandSteps(q, run.id)))?.runnerId === agentbox,
    );
    const overview = await listRunnerOverview(db, workspace.id, NOW);
    proof.expect(
      "the dashboard counts the active run while checks are open",
      overview.find(({ id }) => id === agentbox)?.slots.used === 1,
    );
    await recordRunnerRepositories(db, goldbox, [REPOSITORY], NOW + 1);
    proof.expect("newly allowed capacity admits the held item", (await pass()).includes("c"));
    proof.expect(
      "newly eligible runner owns the third admission",
      (await schedulerRunnerSlots(db, NOW)).find((slot) => slot.itemId === "c")?.runnerId ===
        goldbox,
    );
    const spare = await pair("spare", 1, [REPOSITORY]);
    const alternatives = await createRunnerPlacement({
      store: db,
      now: () => NOW,
    }).candidates({
      itemId: "c",
      role: "implementer",
      purpose: "work",
      profile: { agent: "claude" },
      excludeRunnerIds: [goldbox],
    });
    proof.expect(
      "a failed admission host permits failover",
      alternatives.some((r) => r.id === spare) && !alternatives.some((r) => r.id === goldbox),
    );
    proof.expect(
      "failover replaces the unusable admission choice",
      (await schedulerRunnerSlots(db, NOW)).find((slot) => slot.itemId === "c")?.runnerId === spare,
    );
    await queue("retrying");
    for (let race = 0; race < 3; race++) recordPlacementRace(db, "retrying", goldbox, "scope");
    proof.expect("the racing item skips one admission pass", !(await pass()).includes("retrying"));
    proof.expect(
      "the racing item can take a slot on the next pass",
      (await pass()).includes("retrying"),
    );
  },
} satisfies Proof;
