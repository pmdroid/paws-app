import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { sql, type SQL } from "drizzle-orm";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { systemClock } from "../src/core";
import {
  setIssueVmRunnerSteps,
  latestItemIssueVmSteps,
  JobLoop,
  listJobs,
  listWorkItems,
  OutboxDispatcher,
} from "../src/db";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { recordIssueVmSteps, markIssueVmAwakeSteps } from "../src/issue-vm";
import { questionEffects } from "../src/loop/question-effects";
import { answerSteps } from "../src/questions";
import * as h from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { withoutForeignKeys } from "./pglite-fixtures";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const issue = { linearIssueId: "issue", identifier: "ENG-9", title: "Ok", subIssues: [] };
const created = { dedupeKey: "c", action: "created", sessionId: "ses_1", issueId: "issue" };
const SLOW_POLICY = `specVersion: "0.1"
items:
  - { id: slow, kind: command, gate: beforePR, exec: ["sleep", "5"], timeoutSeconds: 1 }
`;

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

setDefaultTimeout(120_000);

for (const load1 of [32.5, 3])
  test(`a check that times out at load ${load1} on 16 CPUs ${load1 > 16 ? "offers" : "doesn't offer"} Retry in a new VM`, async () => {
    const layout = await h.repoLayout("paws-overloaded-timeout-");
    const seed = path.join(layout.root, "slow-seed");
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", seed, ...args]);
    Bun.spawnSync(["git", "clone", "-q", layout.bare, seed]);
    await h.gitIdentity(seed);
    writeFileSync(path.join(seed, ".agents", "closeout.yaml"), SLOW_POLICY);
    git("commit", "-qam", "Slow check");
    git("push", "-q", "origin", "HEAD:main");
    const { db, close } = await tempStore();
    const execute = (query: SQL) => db.run((q) => q.exec(q.orm.execute(query)));
    await withoutForeignKeys(db);
    const tracker = createFakeTracker([{ ...issue, description: null }]);
    const [jobs, outbox] = [new JobLoop(db, systemClock), new OutboxDispatcher(db, systemClock)];
    const repository = { owner: "pmdroid", repo: "paws-demo" };
    const runner = h.cloneRunnerPg(
      repository,
      async (input) => {
        const checks = input.role === "implementer" && input.checkpoint === false;
        if (input.prepareOnly || !checks) return runAgent(input);
        const item = (await listWorkItems(db))[0]!;
        const runId = item.currentRunId!;
        await db.transaction(function* (q) {
          const now = Date.now();
          const id = yield* recordIssueVmSteps(q, {
            itemId: item.id,
            provider: "boat",
            workspaceId: "w",
            memberUserId: "o",
            spec: { vcpus: 16, memoryGb: 32, diskGb: null, packages: [] },
            now,
          });
          yield* setIssueVmRunnerSteps(q, { id, runnerId: "box" });
          yield* markIssueVmAwakeSteps(q, { id, now });
        });
        await execute(sql`INSERT INTO runner_work(run_id,runner_id,workspace_id,generation,
          runner_fence,command_id,lease_until,ended_at) VALUES(${runId},'box','w',1,0,${runId},0,1)
          ON CONFLICT DO NOTHING`);
        return checksRun(input);
      },
      db,
    );
    const orchestrator = attachOrchestrator({
      ...{ store: db, admission: workspaceAdmission(db), jobs, outbox, tracker, retryBaseMs: 10 },
      ...{ pawsRoot: layout.pawsRoot, home: layout.home, placementPollMs: 1 },
      repositories: [{ ...repository, remoteUrl: layout.bare }],
      remoteExecution: { agentForSession: () => runAgent, agentForItem: () => runner },
      launch(input) {
        const script = path.join(layout.root, `${crypto.randomUUID()}.json`);
        const work = [h.writeOk(runnerCheckout(layout.pawsRoot, input.itemId)), { type: "end" }];
        const steps = input.purpose === "review" ? h.emptyReview().steps : work;
        writeFileSync(script, JSON.stringify({ model: "test-claude-model", steps }));
        return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
      },
    });
    const state = () => h.stateOfPg(db, "ENG-9");
    const resumed = async (reason: string) =>
      (await listJobs(db)).some(
        (job) =>
          job.queue === "run.resume" && (job.payload as { reason?: string }).reason === reason,
      );
    const until = async (done: () => Promise<boolean>) => {
      for (const end = Date.now() + 60_000; Date.now() < end && !(await done());)
        if ((await h.tickWithRestartsPg(jobs, orchestrator, db)) === null) await outbox.tick();
      for (let index = 0; index < 20; index++) await outbox.tick().then(() => outbox.idle());
    };
    try {
      await execute(sql`INSERT INTO runner(id,workspace_id,owner_user_id,name,status,created_at,
        last_seen_at) VALUES('box','w','o','box','active',0,${Date.now()})`);
      await execute(sql`INSERT INTO runner_host_status(runner_id,load_1,cpu_count,reported_at)
        VALUES('box',${load1},16,0)`);
      await orchestrator.onLinearEvent({ ...created, payload: "{}" } as AcceptedLinearEvent);
      await until(async () => (await state()) === "awaiting_input" || (await resumed("findings")));
      if (load1 <= 16) {
        expect([await resumed("findings"), tracker.questions]).toEqual([true, []]);
        return;
      }
      expect(await state()).toBe("awaiting_input");
      expect(tracker.questions[0]!.body).toStartWith(
        "Closeout timed out running slow on box: its load (32.5) was above its 16 CPUs. Retry here, retry in a new VM, or stop? This VM used 16 vCPU and 32 GB of memory.",
      );
      expect(tracker.questions[0]!.options).toEqual(["Retry here", "Retry in a new VM", "Stop"]);
      const reply = { sessionId: "ses_1", deliveryId: "r", body: "Retry in a new VM" };
      await db.transaction((q) =>
        answerSteps(
          q,
          { ...reply, answeredBy: "pascal", now: Date.now() },
          questionEffects(db, { now: Date.now() }),
        ),
      );
      const item = (await listWorkItems(db))[0]!;
      expect((await db.run((q) => latestItemIssueVmSteps(q, item.id)))?.state).toBe("deleting");
      expect([await resumed("answer"), await state()]).toEqual([true, "queued"]);
    } finally {
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    }
  });
