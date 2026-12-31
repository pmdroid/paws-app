import {
  askedQuestions,
  attachTestWork,
  postedTexts,
  TEST_STARTER,
  TEST_WORKSPACE,
  type TestIssue,
} from "./start-work";
import { agentsYaml, useFixtureAgents } from "./fixture-agents";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { JOB_KIND, systemClock } from "../src/core";
import {
  applyWorkItemEvent,
  createAgentAccount,
  enqueueJob,
  getRunProfileSteps,
  saveRunProfileSteps,
  insertIssueVmSteps,
  JobLoop,
  latestItemIssueVmSteps,
  listJobs,
  listWaitsSteps,
  listOutbox,
  listRuns,
  listWorkItems,
  OutboxDispatcher,
  updateLiveIssueVmStateSteps,
  wakeRunnerSlotWaits,
  type ItemRunnerVerdicts,
  type PlacementRefusalCode,
  type Steps,
  listOpenQuestions,
  fixRoundsSteps,
} from "../src/db";
import { issueVmPlacementSteps } from "../src/issue-vm";
import { sweepLiveness } from "../src/liveness";
import { itemPathId } from "../src/loop";
import { parseRepositoryConfig } from "../src/repository-config";
import type { RuntimeList } from "../src/runtimes";
import * as h from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { answerQuestionPg, openQuestionPg } from "./questions";
import { seedCredential, withoutForeignKeys } from "./pglite-fixtures";
import { checksOf } from "./closeout-runner";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const issue: TestIssue = { id: "issue", identifier: "ENG-9", title: "Ok" };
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

const finding = {
  path: "ok.txt",
  line: 1,
  column: 2,
  ruleId: "required-header",
  remediation: "Add the header.",
};

async function verified(
  rulecheck: false | "clean" | "missing" | "findings" | "unjudged" = false,
  mode: "shadow" | "enforce" = "shadow",
) {
  const layout = await h.repoLayout("paws-reviewer-park-");
  const seed = path.join(layout.root, "seed");
  writeFileSync(path.join(seed, "mise.toml"), '[tools]\nbun = "1.4.4"\n');
  await Bun.$`git -C ${seed} add mise.toml`.quiet();
  await Bun.$`git -C ${seed} commit -m "Pin bun on main"`.quiet();
  await Bun.$`git -C ${seed} push origin HEAD:main`.quiet();
  if (rulecheck) {
    const rules = path.join(seed, ".rulecheck", "rules");
    mkdirSync(rules, { recursive: true });
    writeFileSync(path.join(rules, "rule"), "base rule");
    if (mode === "enforce")
      writeFileSync(
        path.join(seed, ".agents", "paws.yaml"),
        `${agentsYaml()}rulecheck: { mode: enforce }\n`,
      );
    const policy = path.join(seed, ".agents", "closeout.yaml");
    writeFileSync(
      policy,
      h.CLOSEOUT_POLICY.replace(/  - id: test\n[\s\S]+?(?=  - id: adversarial-review)/, ""),
    );
    await Bun.$`git -C ${seed} add .`.quiet();
    await Bun.$`git -C ${seed} commit -m "Seed rule and review-only policy"`.quiet();
    await Bun.$`git -C ${seed} push origin HEAD:main`.quiet();
  }
  const settings = useFixtureAgents(layout.pawsRoot);
  let implementerModel = "test-claude-model";
  let reviewer = { agent: "codex", model: "gpt-other" };
  const { db, close } = await tempStore();
  await withoutForeignKeys(db);
  let elapsed = 0;
  const clock = { now: () => Date.now() + elapsed, mono: () => systemClock.mono() + elapsed };
  const [jobs, outbox] = [new JobLoop(db, clock), new OutboxDispatcher(db, clock)];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const reviewed: (string | null | undefined)[] = [];
  const reviewerRuntimes: (RuntimeList | undefined)[] = [];
  const verification: string[] = [];
  const runner = h.cloneRunnerPg(
    repository,
    async (input) => {
      if (input.prepareOnly) return runAgent(input);
      if (input.role === "reviewer") {
        reviewerRuntimes.push(await input.runtimes?.());
        reviewed.push(input.profile?.model);
        verification.push("review");
      }
      if (checksOf(input) && rulecheck) {
        expect(checksOf(input)!.rulecheckMode).toBe(mode);
        verification.push("rulecheck");
        const ran = await checksRun(input);
        return {
          ...ran,
          closeoutReport: JSON.stringify(
            rulecheck === "missing"
              ? {}
              : {
                  ...JSON.parse(ran.closeoutReport!),
                  rulecheck: {
                    outcome: rulecheck,
                    findings: rulecheck === "findings" ? [finding] : [],
                    version: rulecheck === "unjudged" ? null : "fixture",
                    stderrTail: "",
                    ...(rulecheck === "unjudged" ? { reason: "Rulecheck isn't installed" } : {}),
                  },
                },
          ),
        };
      }
      const checks = input.role === "implementer" && input.checkpoint === false;
      return checks && !input.prepareOnly ? checksRun(input) : runAgent(input);
    },
    db,
  );
  const offered: { refusal: Refusal; until?: number } = { refusal: null };
  const owner = { workspaceId: TEST_WORKSPACE, memberUserId: TEST_STARTER };
  const vm = { requests: 0, providers: ["boat"] as ("boat" | "host")[] };
  const attach = (itemRunners: boolean, issueVms = false) =>
    attachTestWork({
      ...{
        store: db,
        admission: workspaceAdmission(db),
        jobs,
        outbox,
        issues: [issue],
        retryBaseMs: 10,
      },
      ...{ pawsRoot: layout.pawsRoot, home: layout.home, placementPollMs: 1, clock },
      repositories: [{ ...repository, remoteUrl: layout.bare }],
      readRepositoryConfig: async () =>
        parseRepositoryConfig(
          agentsYaml({
            implementer: { agent: "claude", model: implementerModel },
            reviewer,
          }) + (mode === "enforce" ? "rulecheck: { mode: enforce }\n" : ""),
        ),
      remoteExecution: { agentForSession: () => runAgent, agentForItem: () => runner },
      ...(itemRunners
        ? {
            // oxlint-disable-next-line require-yield
            itemRunners: function* (_q, _itemId, profile): Steps<ItemRunnerVerdicts> {
              const code = offered.refusal === "empty" ? "offline" : (offered.refusal ?? "other");
              const rejection =
                profile.model === "gpt-other" && offered.refusal ? `no: ${code}` : null;
              const box = {
                id: "box",
                name: "box",
                rejection,
                code,
                hostConfig: null,
                ...(offered.until ? { cooldown: { account: "review", until: offered.until } } : {}),
              };
              const runners = offered.refusal === "empty" ? [] : [box];
              return { repository: null, agent: profile.agent, agentLabel: profile.agent, runners };
            },
          }
        : {}),
      ...(issueVms
        ? {
            issueVm(q, itemId, now) {
              vm.requests++;
              return issueVmPlacementSteps(q, {
                ...owner,
                itemId,
                repository: { kind: "none" },
                providers: vm.providers,
                now,
              });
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
    verification,
    async verdict() {
      const task = itemPathId(await state());
      return Bun.file(path.join(layout.pawsRoot, "runs", task, "closeout-verdict.json")).json();
    },
    offered,
    vm,
    async issueVm() {
      const { id } = await state();
      return db.run((q) => latestItemIssueVmSteps(q, id));
    },
    async asleepIssueVm() {
      const [itemId, now] = [(await state()).id, clock.now()];
      await db.run(function* (q) {
        const id = yield* insertIssueVmSteps(q, { ...owner, itemId, provider: "boat", now });
        yield* updateLiveIssueVmStateSteps(q, { id, state: "asleep", now });
        yield* q.exec(q.orm.update(q.t.issueVm).set({ want: "asleep" }));
      });
    },
    async reverifyWithIssueVms(refusal: Refusal) {
      offered.refusal = refusal;
      for (const agent of ["claude", "codex"] as const) {
        const { id } = await createAgentAccount(db, {
          ownerUserId: TEST_STARTER,
          workspaceId: TEST_WORKSPACE,
          agent,
          now: clock.now(),
        });
        await seedCredential(db, id, agent, clock.now());
      }
      await this.reattach(true);
      await db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ state: "verifying" })));
      const jobId = await this.enqueueReverify();
      await this.drainReverify();
      return (await this.reverifyJobs()).find((job) => job.id === jobId)!;
    },
    async thoughts() {
      return (await listOutbox(db, (await state()).sessionId!)).flatMap(({ payload }) => {
        const { kind, body } = payload as { kind?: string; body?: string };
        return kind === "thought" && body ? [body] : [];
      });
    },
    now: clock.now,
    advance: (ms: number) => (elapsed += ms),
    state,
    rechecks: async () =>
      (await listRuns(db, (await state()).id)).filter((run) => run.kind === "recheck").length,
    reverifyJobs: async () => (await listJobs(db)).filter((j) => j.queue === JOB_KIND.reverify),
    async enqueueReverify(extra = {}) {
      const payload = { itemId: (await state()).id, ...extra };
      return enqueueJob(db, { queue: JOB_KIND.reverify, payload, now: clock.now() });
    },
    async holdRunnerWork() {
      const work = { runId: (await state()).currentRunId!, runnerId: "box", workspaceId: "w" };
      const lease = { generation: 1, runnerFence: 0, commandId: "c", leaseUntil: 9e15 };
      await db.run((q) => q.exec(q.orm.update(q.t.run).set({ status: "ended" })));
      await db.run((q) => q.exec(q.orm.insert(q.t.runnerWork).values({ ...work, ...lease })));
    },
    waits: () => db.run((q) => listWaitsSteps(q)),
    sweep: () => sweepLiveness(db, clock.now(), { pickup: ["verifying"] }),
    tickReverify: () => jobs.tick([JOB_KIND.reverify]),
    async drainReverify() {
      while ((await jobs.tick([JOB_KIND.reverify])) !== null);
    },
    async reattach(issueVms = false) {
      await orchestrator.shutdown();
      orchestrator = attach(true, issueVms);
    },
    reviewWith: (model: string) => (reviewer = { agent: "codex", model }),
    swapAgents() {
      reviewer = { agent: "claude", model: implementerModel };
      implementerModel = "other-claude-model";
    },
    async [Symbol.asyncDispose]() {
      await orchestrator.shutdown().catch(() => undefined);
      settings.release();
      await close();
      await layout.cleanup();
    },
  };
  try {
    await orchestrator.startIssue();
    const fixes = mode === "enforce" && rulecheck === "findings";
    const blocked = rulecheck === "missing" || (mode === "enforce" && rulecheck === "unjudged");
    const ready = async () => {
      const item = await state();
      if (!item) return false;
      if (fixes) return (await db.run((q) => fixRoundsSteps(q, item.id))) > 0;
      return blocked ? item.state === "awaiting_input" : reviewed.length > 0;
    };
    for (const end = Date.now() + 60_000; Date.now() < end && !(await ready());)
      if ((await (fixes ? jobs.tick() : h.tickWithRestartsPg(jobs, orchestrator, db))) === null)
        await outbox.tick();
    expect(await ready()).toBe(true);
    expect(reviewed).toEqual(blocked || fixes ? [] : ["gpt-other"]);
    expect(reviewerRuntimes).toEqual(
      blocked || fixes ? [] : [{ runtimes: [{ tool: "bun", version: "1.4.4" }], notices: [] }],
    );
    while ((await state()).state === "verifying") await jobs.tick();
    return fixture;
  } catch (error) {
    await fixture[Symbol.asyncDispose]();
    throw error;
  }
}

const cases =
  "model_not_offered model_not_offered:changed model_not_offered:unnamed model_not_offered:implementer no_free_capacity no_free_capacity:held installing";
for (const name of [...cases.split(" "), "empty", "not_signed_in"])
  test(`a recheck no runner can review (${name}) parks without a run, then starts`, async () => {
    const [refusal, variant] = name.split(":") as [Refusal, string?];
    await using f = await verified();
    f.offered.refusal = refusal;
    await f.reattach();
    if (variant === "held") await f.holdRunnerWork();
    const runId = (await f.state()).currentRunId!;
    // Why: A run that an earlier version saved has no agents from paws.yaml.
    if (variant === "unnamed")
      await f.db.run(function* (q) {
        const saved = (yield* getRunProfileSteps(q, runId)) as {
          repositoryConfig?: Record<string, unknown>;
        };
        const { agents: _agents, ...repositoryConfig } = saved.repositoryConfig ?? {};
        yield* saveRunProfileSteps(q, runId, { ...saved, repositoryConfig }, f.now());
      });
    const before = await f.rechecks();
    const jobId = await f.enqueueReverify();
    await f.drainReverify();
    const parked = (await f.reverifyJobs()).find((job) => job.id === jobId)!;
    const why = refusal === "empty" ? "no_runner" : refusal;
    expect(parked.status).toBe("pending");
    expect(parked.payload).not.toHaveProperty("verificationWaitReason");
    expect(parked.payload).not.toHaveProperty("verificationWaitSince");
    expect(await f.waits()).toMatchObject([{ reason: why, atDeadline: "ask" }]);
    expect(parked.runAt).toBeGreaterThan(Date.now() + 4 * 60_000);
    expect([await f.rechecks(), f.reviewed.length]).toEqual([before, 1]);
    expect(await listOpenQuestions(f.db)).toEqual([]);
    if (variant === "changed") {
      const { id: itemId } = await f.state();
      const reason = "reviewer_model_conflict";
      const { id } = await openQuestionPg(f.db, {
        ...{ itemId, sessionId: "session", body: "Which model?", reason },
        options: ["codex gpt-other"],
      });
      await answerQuestionPg(f.db, id, { answer: "codex gpt-other", answeredBy: "owner" });
      f.advance(1000);
    }
    const renamed = variant === "changed" || variant === "unnamed";
    if (renamed) f.reviewWith("gpt-alt");
    else f.offered.refusal = null;
    if (variant === "implementer") f.swapAgents();
    await wakeRunnerSlotWaits(f.db, "box", f.now());
    await f.drainReverify();
    expect(await f.rechecks()).toBe(before + 1);
    expect(await f.waits()).toEqual([]);
    expect(await listOpenQuestions(f.db)).toEqual([]);
    expect((await f.reverifyJobs()).find((job) => job.id === jobId)!.status).toBe("done");
    if (variant === "implementer")
      expect((await postedTexts(f.db, "thought")).map((update) => update.body)).toContain(
        "`.agents/paws.yaml` now names claude test-claude-model as the reviewer, but the same model wrote this change. codex gpt-other stays its reviewer.",
      );
    if (!renamed) return;
    const { currentRunId } = await f.state();
    expect(await f.db.run((q) => getRunProfileSteps(q, currentRunId!))).toMatchObject({
      profiles: { reviewer: { agent: "codex", model: "gpt-alt" } },
    });
    expect((await postedTexts(f.db, "thought")).map((update) => update.body)).toContain(
      "`.agents/paws.yaml` now names codex gpt-alt as the reviewer, so it reviews from here on.",
    );
  });

test("a Closeout that goes on after its checks doesn't look for a reviewer first", async () => {
  await using f = await verified();
  f.offered.refusal = "other";
  await f.reattach();
  const waitsFor = ["ended"];
  const jobId = await f.enqueueReverify({ waitsFor });
  await f.drainReverify();
  expect((await f.reverifyJobs()).find((job) => job.id === jobId)!.status).toBe("done");
  expect(await listOpenQuestions(f.db)).toEqual([]);
});

test("a recheck with no runner and no issue VM asks for the item's issue VM", async () => {
  await using f = await verified();
  const parked = await f.reverifyWithIssueVms("empty");
  expect(await f.issueVm()).toMatchObject({ state: "creating", want: "awake" });
  expect(parked.status).toBe("pending");
  expect(await f.waits()).toMatchObject([{ reason: "offline" }]);
  expect(await f.thoughts()).toContain("Requested an issue VM on boat.");
  expect(await listOpenQuestions(f.db)).toEqual([]);
});

test("a recheck with no runner wakes the item's sleeping issue VM", async () => {
  await using f = await verified();
  await f.asleepIssueVm();
  await f.reverifyWithIssueVms("empty");
  expect(await f.issueVm()).toMatchObject({ state: "asleep", want: "awake" });
});

test("a recheck a connected runner can review asks for no issue VM", async () => {
  await using f = await verified();
  const before = await f.rechecks();
  expect((await f.reverifyWithIssueVms(null)).status).toBe("done");
  expect([await f.rechecks(), f.vm.requests, await f.issueVm()]).toEqual([before + 1, 0, null]);
});

test("a recheck no issue VM can serve asks once after 20 minutes", async () => {
  await using f = await verified();
  f.vm.providers = [];
  await f.reverifyWithIssueVms("empty");
  const [first] = await f.waits();
  expect(first?.reason).toBe("no_runner");
  expect(first!.deadlineAt! - first!.since).toBe(20 * 60_000);
  await f.reattach(true);
  f.advance(19 * 60_000);
  await f.drainReverify();
  await f.sweep();
  expect(await f.waits()).toMatchObject([{ since: first!.since, deadlineAt: first!.deadlineAt }]);
  expect(await listOpenQuestions(f.db)).toEqual([]);
  f.advance(60_000);
  await f.sweep();
  await f.sweep();
  const questions = await listOpenQuestions(f.db);
  expect(questions).toHaveLength(1);
  expect(questions[0]).toMatchObject({ options: ["Keep waiting", "Stop"] });
  expect(JSON.stringify(questions)).toContain("No runner is available for this item's Closeout");
  expect(await f.issueVm()).toBeNull();
});

test("a recheck waiting for a reviewer's usage limit asks for no issue VM", async () => {
  await using f = await verified();
  const until = f.now() + 2 * 60 * 60_000;
  f.offered.until = until;
  const parked = await f.reverifyWithIssueVms("quota_cooldown");
  expect(await f.waits()).toMatchObject([
    { reason: "quota_cooldown", deadlineAt: until, atDeadline: "retry" },
  ]);
  expect(parked.runAt).toBe(until);
  expect([f.vm.requests, await f.issueVm()]).toEqual([0, null]);
  f.advance(119 * 60_000);
  await f.sweep();
  expect(await f.tickReverify()).toBeNull();
  expect(await listOpenQuestions(f.db)).toEqual([]);
  f.offered.refusal = null;
  f.advance(60_000);
  await f.sweep();
  expect((await f.tickReverify())?.id).toBe(parked.id);
  expect(await f.waits()).toEqual([]);
  expect(await listOpenQuestions(f.db)).toEqual([]);
});

test("a reverify job parked for an old head or policy ends without a recheck", async () => {
  await using f = await verified();
  const before = await f.rechecks();
  const old = await f.enqueueReverify({ reverifyTarget: { head: "1".repeat(40), policy: "old" } });
  expect([(await f.tickReverify())?.id, await f.rechecks()]).toEqual([old, before]);
});

for (const stale of ["version", "target", "version with successor"]) {
  test(`discarding a stale reverify (${stale}) leaves one current check`, async () => {
    await using f = await verified();
    const { id } = await f.state();
    const before = await f.rechecks();
    if (stale === "target") await applyWorkItemEvent(f.db, id, "reverify_requested");
    const old = await f.enqueueReverify(
      stale === "target" ? { reverifyTarget: { head: "1".repeat(40), policy: "old" } } : {},
    );
    if (stale !== "target") await applyWorkItemEvent(f.db, id, "reverify_requested");
    const current = await f.state();
    const successor = stale === "version with successor" ? await f.enqueueReverify() : null;
    expect((await f.tickReverify())?.id).toBe(old);
    const pending = (await f.reverifyJobs()).filter((j) => j.status === "pending");
    expect(pending).toHaveLength(1);
    if (successor) expect(pending[0]?.id).toBe(successor);
    else
      expect(pending[0]?.payload).toMatchObject({
        itemId: id,
        runId: current.currentRunId,
        recheckHead: true,
        failClosed: true,
      });
    expect(await f.rechecks()).toBe(before);
    await f.drainReverify();
    expect(await f.rechecks()).toBe(before + 1);
  });
}

test("two queued reverify jobs for the same head run once", async () => {
  await using f = await verified();
  const before = await f.rechecks();
  const [older, newer] = [await f.enqueueReverify(), await f.enqueueReverify()];
  const status = async (id: number) =>
    (await f.reverifyJobs()).find((job) => job.id === id)!.status;
  const seen = async () => [await status(older), await status(newer), await f.rechecks()];
  expect((await f.tickReverify())?.id).toBe(older);
  expect(await seen()).toEqual(["done", "pending", before]);
  await f.drainReverify();
  expect(await seen()).toEqual(["done", "done", before + 1]);
});

test("a newer reverify job for another head does not supersede an older one", async () => {
  await using f = await verified();
  const before = await f.rechecks();
  const older = await f.enqueueReverify();
  await f.enqueueReverify({ reverifyTarget: { head: "0".repeat(40), policy: "other" } });
  expect((await f.tickReverify())?.id).toBe(older);
  expect(await f.rechecks()).toBe(before + 1);
});

test("Closeout schedules runner Rulecheck before review with no policy commands", async () => {
  await using f = await verified("clean");
  expect(f.verification).toEqual(["rulecheck", "review"]);
});

test("a missing runner Rulecheck result blocks Closeout as Not evaluated", async () => {
  await using f = await verified("missing");
  expect(f.verification).toEqual(["rulecheck"]);
  expect(JSON.stringify(await listOpenQuestions(f.db))).toContain(
    "Rulecheck: Not evaluated (the runner returned no valid Rulecheck result).",
  );
});

for (const outcome of ["findings", "unjudged"] as const) {
  test(`Monitor accepts Rulecheck ${outcome} and records it in the summary`, async () => {
    await using f = await verified(outcome);
    const verdict = await f.verdict();
    expect(verdict).toMatchObject({ outcome: "accepted", rulecheck: { mode: "shadow", outcome } });
    expect(verdict.summary).toContain(
      outcome === "findings"
        ? "rulecheck: 1 findings (monitor)"
        : "rulecheck: 0 findings (monitor) — unjudged",
    );
    expect(await listOpenQuestions(f.db)).toEqual([]);
    const item = await f.state();
    expect(await f.db.run((q) => fixRoundsSteps(q, item.id))).toBe(0);
  });
}

test("Fail sends Rulecheck findings back in a single fix round", async () => {
  await using f = await verified("findings", "enforce");
  const item = await f.state();
  expect(await f.db.run((q) => fixRoundsSteps(q, item.id))).toBe(1);
  const jobs = (await listJobs(f.db)).filter((job) => job.queue === JOB_KIND.resume);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]!.payload).toMatchObject({
    handoff: expect.stringContaining("ok.txt:1:2 [required-header] Add the header."),
  });
});

test("Fail asks once when Rulecheck cannot judge the head", async () => {
  await using f = await verified("unjudged", "enforce");
  expect(await f.verdict()).toMatchObject({ outcome: "blocked" });
  expect(await askedQuestions(f.db)).toMatchObject([{ reason: "blocked_check" }]);
  expect(await listOpenQuestions(f.db)).toEqual([
    expect.objectContaining({ options: ["Retry Closeout", "Stop"] }),
  ]);
});

test("a repository without rules has no Rulecheck summary line", async () => {
  await using f = await verified();
  expect((await f.verdict()).summary).not.toContain("rulecheck:");
});
