import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { useMemorySettings } from "../src/config";
import { JOB_KIND, systemClock } from "../src/core";
import {
  enqueueJob,
  JobLoop,
  listJobs,
  listRuns,
  listWorkItems,
  OutboxDispatcher,
  wakeRunnerSlotWaits,
  type ItemRunnerVerdicts,
  type PlacementRefusalCode,
  type Steps,
} from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import * as h from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const issue = { linearIssueId: "issue", identifier: "ENG-9", title: "Ok", subIssues: [] };
const created = { dedupeKey: "c", action: "created", sessionId: "ses_1", issueId: "issue" };
setDefaultTimeout(120_000);

async function checksRun(input: RunAgentOptions): Promise<RunAgentResult> {
  const session = createCloseoutSession(input.worktreePath, {
    policy: async () => workspacePolicyFiles(input.worktreePath),
  });
  for (const id of (JSON.parse(await session.report()) as { pending: string[] }).pending)
    await session.run(id);
  const closeoutReport = await session.report({ probes: true });
  const ended = { stopReason: "end_turn", cancelled: false, timedOut: false } as const;
  return { role: input.role, ...ended, authRequired: false, agentExited: true, closeoutReport };
}

type Refusal = PlacementRefusalCode | "empty" | null;

async function verified() {
  const layout = await h.repoLayout("paws-reviewer-park-");
  const settings = useMemorySettings(
    layout.pawsRoot,
    `[agents.defaults.implementer]\nagent = "claude"\nmodel = "test-claude-model"\n[agents.defaults.reviewer]\nagent = "codex"\nmodel = "gpt-other"\n`,
  );
  const { db, close } = await tempStore();
  await withoutForeignKeys(db);
  const tracker = createFakeTracker([{ ...issue, description: null }]);
  const [jobs, outbox] = [new JobLoop(db, systemClock), new OutboxDispatcher(db, systemClock)];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const reviewed: (string | null | undefined)[] = [];
  const runner = h.cloneRunnerPg(
    repository,
    async (input) => {
      if (input.role === "reviewer" && !input.prepareOnly) reviewed.push(input.profile?.model);
      const checks = input.role === "implementer" && input.checkpoint === false;
      return checks && !input.prepareOnly ? checksRun(input) : runAgent(input);
    },
    db,
  );
  const offered: { refusal: Refusal } = { refusal: null };
  const attach = (itemRunners: boolean) =>
    attachOrchestrator({
      ...{ store: db, admission: workspaceAdmission(db), jobs, outbox, tracker, retryBaseMs: 10 },
      ...{ pawsRoot: layout.pawsRoot, home: layout.home, placementPollMs: 1 },
      repositories: [{ ...repository, remoteUrl: layout.bare }],
      remoteExecution: { agentForSession: () => runAgent, agentForItem: () => runner },
      ...(itemRunners
        ? {
            // oxlint-disable-next-line require-yield
            itemRunners: function* (_q, _itemId, profile): Steps<ItemRunnerVerdicts> {
              const code = offered.refusal === "empty" ? "offline" : (offered.refusal ?? "other");
              const rejection = offered.refusal && `refused: ${code}`;
              const box = { id: "box", name: "box", rejection, code, hostConfig: null };
              const runners = offered.refusal === "empty" ? [] : [box];
              return { repository: null, agent: profile.agent, runners };
            },
          }
        : {}),
      launch(input) {
        const script = path.join(layout.root, `${crypto.randomUUID()}.json`);
        const work = [h.writeOk(runnerCheckout(layout.pawsRoot, input.itemId)), { type: "end" }];
        const steps = input.purpose === "review" ? h.emptyReview().steps : work;
        const model = input.role === "reviewer" ? "test-codex-model" : "test-claude-model";
        writeFileSync(script, JSON.stringify({ model, models: [model, "gpt-other"], steps }));
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
  let orchestrator = attach(false);
  const state = async () => (await listWorkItems(db))[0]!;
  const fixture = {
    db,
    reviewed,
    offered,
    state,
    rechecks: async () =>
      (await listRuns(db, (await state()).id)).filter((run) => run.kind === "recheck").length,
    reverifyJobs: async () => (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify),
    async enqueueReverify(extra = {}) {
      const payload = { itemId: (await state()).id, ...extra };
      return enqueueJob(db, { queue: JOB_KIND.reverify, payload, now: Date.now() });
    },
    async holdRunnerWork() {
      const runId = (await state()).currentRunId!;
      const work = { runId, runnerId: "box", workspaceId: "w", generation: 1, runnerFence: 0 };
      await db.run((q) => q.exec(q.orm.update(q.t.run).set({ status: "ended" })));
      await db.run((q) =>
        q.exec(q.orm.insert(q.t.runnerWork).values({ ...work, commandId: "c", leaseUntil: 9e15 })),
      );
    },
    tickReverify: () => jobs.tick([JOB_KIND.reverify]),
    async drainReverify() {
      while ((await jobs.tick([JOB_KIND.reverify])) !== null);
    },
    async reattach() {
      await orchestrator.shutdown();
      orchestrator = attach(true);
    },
    async [Symbol.asyncDispose]() {
      await orchestrator.shutdown().catch(() => undefined);
      settings.release();
      await close();
      await layout.cleanup();
    },
  };
  try {
    await orchestrator.onLinearEvent({ ...created, payload: "{}" } as AcceptedLinearEvent);
    for (const end = Date.now() + 60_000; Date.now() < end && reviewed.length === 0;)
      if ((await h.tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
    expect(reviewed).toEqual(["gpt-other"]);
    while ((await state()).state === "verifying") await jobs.tick();
    return fixture;
  } catch (error) {
    await fixture[Symbol.asyncDispose]();
    throw error;
  }
}

const cases = ["model_not_offered", "no_free_capacity", "no_free_capacity held", "empty"];
for (const [refusal, held] of cases.map((name) => name.split(" ") as [Refusal, string?]))
  test(`a recheck no runner can review (${refusal} ${held}) parks without a run, then starts`, async () => {
    await using f = await verified();
    expect((await f.state()).state).toBe("merge_queue");
    f.offered.refusal = refusal;
    await f.reattach();
    if (held) await f.holdRunnerWork();
    const before = await f.rechecks();
    const jobId = await f.enqueueReverify();
    await f.drainReverify();
    const parked = (await f.reverifyJobs()).find((job) => job.id === jobId)!;
    expect(parked.status).toBe("pending");
    const reason = refusal === "empty" ? "offline" : refusal;
    expect(parked.payload).toMatchObject({ verificationWaitReason: reason });
    expect(parked.runAt).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect([await f.rechecks(), f.reviewed.length]).toEqual([before, 1]);
    f.offered.refusal = null;
    await wakeRunnerSlotWaits(f.db, "box", Date.now());
    await f.drainReverify();
    expect(await f.rechecks()).toBe(before + 1);
    expect((await f.reverifyJobs()).find((job) => job.id === jobId)!.status).toBe("done");
  });

for (const stale of [false, true])
  test(`two queued reverify jobs run once${stale ? " when the older is parked for an old head" : ""}`, async () => {
    await using f = await verified();
    const before = await f.rechecks();
    const old = stale ? { reverifyTarget: { head: "1".repeat(40), policy: "old" } } : {};
    const [older, newer] = [await f.enqueueReverify(old), await f.enqueueReverify()];
    const status = async (id: number) =>
      (await f.reverifyJobs()).find((job) => job.id === id)!.status;
    expect((await f.tickReverify())?.id).toBe(older);
    expect([await status(older), await status(newer), await f.rechecks()]).toEqual([
      "done",
      "pending",
      before,
    ]);
    await f.drainReverify();
    expect([await status(newer), await f.rechecks()]).toEqual(["done", before + 1]);
  });

test("a newer reverify job for another head does not supersede an older one", async () => {
  await using f = await verified();
  const before = await f.rechecks();
  const older = await f.enqueueReverify();
  await f.enqueueReverify({ reverifyTarget: { head: "0".repeat(40), policy: "other" } });
  expect((await f.tickReverify())?.id).toBe(older);
  expect(await f.rechecks()).toBe(before + 1);
});
