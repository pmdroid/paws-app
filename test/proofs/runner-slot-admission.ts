import { generateKeyPairSync } from "node:crypto";
import { eq } from "drizzle-orm";
import { json, seed } from "../pglite-fixtures";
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
  takeTestPermit,
  releaseTestPermit,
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
    "Two agent turns fit on a two-slot runner alongside checks, health commands, rebase and helpers. A third waits until another runner allows the repository.",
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
    const work = createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32),
      now: () => NOW,
    });
    const expiresAt = NOW + 60_000;
    const assignment = (itemId: string, runId: string) => ({
      id: `assignment-${itemId}`,
      runnerId: agentbox,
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
      return {
        ...assignment(itemId, runId),
        type: "checks" as const,
        repository: { ...repository, baseSha: "a".repeat(40) },
        closeoutRulesFirst: true as const,
        rulecheckMode: "enforce" as const,
      };
    };
    const firstChecks = await checks("checks");
    const freshPermit = (runId: string) =>
      takeTestPermit(db, { runId, runnerId: agentbox, now: NOW, cpus: 4, memoryGb: 1 });
    proof.expect(
      "the first check claims the available CPU budget",
      (await freshPermit(firstChecks.runId)).granted,
    );
    await db.transaction((q) => work.assignSteps(q, firstChecks));
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.runnerCommand).values(
          ["probe", "login_check"].map((kind) => ({
            id: kind,
            kind,
            runnerId: agentbox,
            envelope: json(db, {}),
            expiresAt,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.runnerRepositoryCommand).values({
          id: "rebase",
          runnerId: agentbox,
          itemId: "checks",
          payload: '{"type":"rebase"}',
          state: "pending",
          expiresAt,
          createdAt: NOW,
        }),
      (q) =>
        q.orm.insert(q.t.runnerHelper).values({
          id: "classify",
          purpose: "classify",
          runnerId: agentbox,
          workspaceId: workspace.id,
          sessionId: "session-checks",
          sessionGeneration: 1,
          runnerFence: 0,
          envelope: json(db, {}),
          expiresAt,
          acknowledgedAt: NOW,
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
          ...assignment("a", run.id),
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
    const second = await verifyingRun("b");
    const account = chosen?.account?.named
      ? { accountId: chosen.account.accountId, bindingId: chosen.account.bindingId }
      : undefined;
    await db.transaction((q) =>
      work.assignSteps(q, {
        ...assignment("b", second),
        type: "review",
        profile,
        repository: { ...repository, baseSha: "a".repeat(40) },
        prompt: "Review",
        ...(account ? { account } : {}),
      }),
    );
    const secondChecks = await checks("more-checks");
    proof.expect(
      "the next check waits while the first check uses the CPU budget",
      !(await freshPermit(secondChecks.runId)).granted,
    );
    await releaseTestPermit(db, firstChecks.runId, NOW, true);
    proof.expect(
      "the next check claims the CPU budget after release",
      (await freshPermit(secondChecks.runId)).granted,
    );
    await db.transaction((q) => work.assignSteps(q, secondChecks));
    const overview = (await listRunnerOverview(db, workspace.id, NOW)).find(
      (r) => r.id === agentbox,
    );
    proof.expect(
      "the dashboard counts the run and review as the two occupied slots",
      overview?.slots.used === 2 && overview.slots.total === 2,
      overview?.slots,
    );
    proof.expect(
      "a third agent turn cannot start while both slots are occupied",
      !(await pass()).includes("c") && (await getWorkItem(db, "c"))?.state === "queued",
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
