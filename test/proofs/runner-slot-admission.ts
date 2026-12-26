import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import {
  claimNextJob,
  getWorkItem,
  getWorkItemRepositorySteps,
  insertRun,
  openRunnerWorkCommandSteps,
  listAgentBindings,
  listItemHolds,
  listRunnerOverview,
  markRunSteps,
  recordRunnerRepositories,
  schedulerRunnerSlots,
} from "../../src/db";
import { createRunnerPlacement, itemRunnerVerdictsSteps } from "../../src/runner-placement";
import { JOB_KIND, repositoryIdOf, RunnerCapacityWait } from "../../src/core";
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
    "One agent turn and one check fill two single-slot runners. Queued work can start when another runner allows the repository.",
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
    const goldbox = await pair("goldbox", 1, ["other/repo"]);
    for (const id of ["a", "b", "c"]) await queue(id);
    proof.expect("a repository refused everywhere stays queued", (await pass()).length === 0);
    proof.expect(
      "no refused start can be claimed",
      (await claimNextJob(db, { now: NOW, queues: [JOB_KIND.start] })) === null,
    );
    const checkbox = await pair("checkbox", 1, [REPOSITORY]);
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32),
      now: () => NOW,
    });
    const expiresAt = NOW + 60_000;
    const assignment = (itemId: string, runId: string, runnerId = checkbox) => ({
      id: `assignment-${itemId}`,
      runnerId,
      workspaceId: workspace.id,
      runId,
      itemId,
      generation: 1,
      issuedAt: NOW,
      expiresAt,
    });
    const verifyingRun = async (itemId: string) => {
      const run = await insertRun(db, { itemId, now: NOW, status: "active" });
      await seed(db, (q) =>
        q.orm
          .update(q.t.workItem)
          .set({ state: "verifying", currentRunId: run.id })
          .where(eq(q.t.workItem.id, itemId)),
      );
      return run.id;
    };
    const checks = async (itemId: string) => {
      await queue(itemId);
      const runId = await verifyingRun(itemId);
      const repository = (await db.run((q) => getWorkItemRepositorySteps(q, itemId)))!;
      await db.transaction((q) =>
        work.assignSteps(q, {
          ...assignment(itemId, runId),
          type: "checks",
          repository: { id: repositoryIdOf(repository), baseSha: "a".repeat(40) },
          closeoutRulesFirst: true,
          rulecheckMode: "enforce",
        }),
      );
      return runId;
    };
    const checkRunId = await checks("checks");
    const agentbox = await pair("agentbox", 1, [REPOSITORY]);
    const admitted = await pass();
    proof.expect("the check leaves room for one item", Bun.deepEquals(admitted, ["a"]), admitted);
    proof.expect(
      "each admitted item reserves only the runner that accepts it",
      (await schedulerRunnerSlots(db, NOW)).length === 1 &&
        (await schedulerRunnerSlots(db, NOW)).every((slot) => slot.runnerId === agentbox),
    );
    const claims = [];
    for (let i = 0; i < admitted.length; i++)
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
      "the wait reason names no runner while an eligible runner is full",
      (await listItemHolds(db)).find((hold) => hold.itemId === "c")?.blockers[0] ===
        "Waiting for a free runner",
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
          ...assignment("a", run.id, agentbox),
          profile,
          ...(chosen?.account?.named
            ? {
                account: {
                  accountId: chosen.account.accountId,
                  bindingId: chosen.account.bindingId,
                },
              }
            : {}),
          repository: { id: repositoryIdOf(repository), baseSha: "a".repeat(40) },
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
    const wait = await checks("more-checks").then(
      () => null,
      (error: unknown) => error,
    );
    proof.expect("a second check needs a free slot", wait instanceof RunnerCapacityWait);
    await work.finish(checkRunId, 1);
    await db.run((q) => markRunSteps(q, checkRunId, "ended", NOW));
    const second = await verifyingRun("b");
    const binding = (await listAgentBindings(db, workspace.id)).find(
      ({ runnerId }) => runnerId === checkbox,
    )!;
    await db.transaction((q) =>
      work.assignSteps(q, {
        ...assignment("b", second),
        type: "review",
        profile,
        repository: { id: repositoryIdOf(repository), baseSha: "a".repeat(40) },
        prompt: "Review",
        account: { accountId: binding.accountId, bindingId: binding.id },
      }),
    );
    const runners = await listRunnerOverview(db, workspace.id, NOW);
    const slots = [agentbox, checkbox].map((id) => runners.find((r) => r.id === id)?.slots);
    proof.expect(
      "dashboard shows both runners busy",
      slots.every((slot) => slot?.used === 1 && slot.total === 1),
      slots,
    );
    proof.expect("a third agent turn stays queued", !(await pass()).includes("c"));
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
