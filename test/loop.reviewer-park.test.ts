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
  type Db,
  type ItemRunnerVerdicts,
  type Job,
  type PlacementRefusalCode,
  type Steps,
  type WorkItemRecord,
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

type Fixture = {
  db: Db;
  reviewed: (string | null | undefined)[];
  offered: { refusal: PlacementRefusalCode | "empty" | null };
  state(): Promise<WorkItemRecord>;
  rechecks(): Promise<number>;
  reverifyJobs(): Promise<Job[]>;
  enqueueReverify(): Promise<number>;
  tickReverify(): Promise<Job | null>;
  drainReverify(): Promise<void>;
  reattach(): Promise<void>;
};

async function verified(body: (f: Fixture) => Promise<void>) {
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
  const offered: Fixture["offered"] = { refusal: null };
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
  const fixture: Fixture = {
    db,
    reviewed,
    offered,
    state,
    rechecks: async () =>
      (await listRuns(db, (await state()).id)).filter((run) => run.kind === "recheck").length,
    reverifyJobs: async () => (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify),
    async enqueueReverify() {
      const payload = { itemId: (await state()).id };
      return enqueueJob(db, { queue: JOB_KIND.reverify, payload, now: Date.now() });
    },
    tickReverify: () => jobs.tick([JOB_KIND.reverify]),
    async drainReverify() {
      while ((await jobs.tick([JOB_KIND.reverify])) !== null);
    },
    async reattach() {
      await orchestrator.shutdown();
      orchestrator = attach(true);
    },
  };
  try {
    await orchestrator.onLinearEvent({ ...created, payload: "{}" } as AcceptedLinearEvent);
    for (const end = Date.now() + 60_000; Date.now() < end && reviewed.length === 0;)
      if ((await h.tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
    expect(reviewed).toEqual(["gpt-other"]);
    while ((await state()).state === "verifying") await jobs.tick();
    await body(fixture);
  } finally {
    await orchestrator.shutdown().catch(() => undefined);
    settings.release();
    await close();
    await layout.cleanup();
  }
}

for (const refusal of ["model_not_offered", "no_free_capacity", "empty"] as const)
  test(`a recheck no runner can review (${refusal}) parks without a run and starts once one can`, () =>
    verified(async (f) => {
      expect((await f.state()).state).toBe("merge_queue");
      f.offered.refusal = refusal;
      await f.reattach();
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
    }));

test("two reverify jobs for the same head run once", () =>
  verified(async (f) => {
    const before = await f.rechecks();
    const [older, newer] = [await f.enqueueReverify(), await f.enqueueReverify()];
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
  }));
