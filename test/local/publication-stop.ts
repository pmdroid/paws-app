import { fixtureRepositoryConfig } from "../fixture-agents";
import assert from "node:assert/strict";
import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  enqueueJob,
  getWorkItem,
  JobLoop,
  OutboxDispatcher,
  pgSchema,
  insertRun,
  setCurrentRun,
  saveCheckpoint,
  saveRunResult,
  applyWorkCommand,
  applyWorkItemEvent,
  applyWorkCommandSteps,
  type Q,
} from "../../src/db";
import { boundGitHubHost } from "../../packages/plugin-github/src/host";
import { createFetchGitHubClient } from "../../packages/plugin-github/src/github";
import { closeStoppedChange } from "../../src/loop/close-change";
import { Orchestrator, type OrchestratorOptions } from "../../src/loop";
import { createAdmission } from "../../src/scheduler";
import { confirmFakeMergePg } from "../fake-workspace";
import { candidateRef, git, mirrorPath, runDir } from "../../src/acp";
import { guardedGitHub } from "../../packages/plugin-github/src/host";
import { publicationGuard } from "../../src/loop/publication";
import { tempStore } from "../pglite";
import { forGitHub } from "../github-repository";
import { askedQuestions, startTestWork, testIssue, type TestIssue } from "../start-work";

const { job } = pgSchema;

export async function probePublicationStop(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const write = (update: (q: Q) => PromiseLike<unknown>) => db.run((q) => q.exec(update(q)));
  const jobRows = (where: SQL | undefined) =>
    db.run((q) =>
      q.all(
        q.orm
          .select({
            id: job.id,
            queue: job.queue,
            status: job.status,
            attempts: job.attempts,
            runAt: job.runAt,
          })
          .from(job)
          .where(where),
      ),
    );
  const forItem = (itemId: string) => sql`${job.payload}->>'itemId' = ${itemId}`;
  const setItem = (id: string, set: Partial<typeof pgSchema.workItem.$inferInsert>) =>
    write((q) => q.orm.update(q.t.workItem).set(set).where(eq(q.t.workItem.id, id)));
  const clock = new FakeClock(1000);
  const calls: { method: string; path: string; body: unknown }[] = [];
  let open = true;
  let patchFails = true;
  let wrongBranch = false;
  let wrongFork = false;
  let duplicates = false;
  let branch = "";
  let ownedBranch = "";
  let onToken: (() => void) | undefined;
  const pull = () => ({
    number: 7,
    html_url: "https://github.com/owner/repo/pull/7",
    title: "Stop",
    state: "open",
    user: null,
    head: {
      ref: wrongBranch ? "somebody-else" : branch,
      sha: "a".repeat(40),
      repo: { full_name: wrongFork ? "foreign/repo" : "owner/repo" },
    },
    base: { ref: "main", sha: "b".repeat(40), repo: { full_name: "owner/repo" } },
    created_at: "2026-01-01T00:00:00Z",
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (
        request.method === "DELETE" &&
        url.pathname.startsWith("/repos/owner/repo/git/refs/paws/")
      )
        return new Response(null, { status: 204 });
      calls.push({
        method: request.method,
        path: url.pathname + url.search,
        body: request.method === "PATCH" ? await request.json() : null,
      });
      if (request.method === "GET") {
        if (url.pathname === `/repos/owner/repo/git/ref/heads/${ownedBranch}`)
          return new Response(null, { status: 404 });
        if (url.pathname === "/repos/owner/repo/git/ref/heads/main")
          return Response.json({ object: { type: "commit", sha: "b".repeat(40) } });
        return Response.json(open ? (duplicates ? [pull(), pull()] : [pull()]) : []);
      }
      if (request.method === "PATCH" && patchFails)
        return Response.json({ message: "temporary error" }, { status: 503 });
      if (request.method === "PATCH") {
        open = false;
        return Response.json({ ...pull(), state: "closed" });
      }
      throw new Error("Unexpected GitHub operation");
    },
  });
  const github = {
    appId: "unused",
    installationId: "unused",
    privateKeyPem: "unused",
    client: createFetchGitHubClient(fetch, server.url.origin),
    tokenProvider: {
      mode: "token" as const,
      async tokenFor() {
        onToken?.();
        return "synthetic-operation-token";
      },
    },
  };
  const repository = {
    owner: "owner",
    repo: "repo",
    remoteUrl: "https://github.com/owner/repo.git",
  };
  let joined = 0;
  const waiting = new Set<string>();
  const admission = createAdmission({ db });
  let mayMerge: ((itemId: string) => Promise<boolean>) | undefined;
  const create = (scheduling?: OrchestratorOptions["scheduling"]) => {
    const jobs = new JobLoop(db, clock);
    const orchestrator = new Orchestrator({
      readRepositoryConfig: fixtureRepositoryConfig,
      store: db,
      jobs,
      outbox: new OutboxDispatcher(db, clock),
      clock,
      pawsRoot: root,
      repositories: [repository],
      githubForRepository: forGitHub(() => github),
      admission: {
        ...admission,
        canMerge: async (itemId) =>
          !waiting.has(itemId) && ((await mayMerge?.(itemId)) ?? true)
            ? await admission.canMerge(itemId)
            : { ok: false, held: "blocked" },
      },
      scheduling,
      remoteExecution: {
        agentForSession: () => {
          throw new Error("No helper may launch");
        },
        agentForItem: () => async () => {
          throw new Error("No agent may launch");
        },
        async cancelItem() {
          joined += 1;
        },
      },
    });
    return { orchestrator, jobs };
  };
  let current = create();
  const start = (identifier: string, issue: Partial<TestIssue> = {}) =>
    startTestWork(db, testIssue(identifier, issue), [repository]);
  const refused = async () => ({ state: "refused", message: "Unused" }) as const;
  const { changes } = boundGitHubHost(github, { gitAccess: refused, bot: refused });
  const input = () => ({ changes, repository: "owner/repo", branch });
  try {
    const { id: itemId } = await start("STOP-1");
    await setItem(itemId, { state: "merge_queue" });
    branch = (await getWorkItem(db, itemId))!.branchName;
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId },
      jobKey: "old-merge",
      now: clock.now(),
    });
    await assert.rejects(
      db.transaction(function* (q) {
        yield* applyWorkCommandSteps(q, {
          type: "stop",
          source: "dashboard",
          itemId,
          requestedAt: clock.now(),
        });
        throw new Error("Rollback Stop");
      }),
    );
    observe(
      "canonical Stop and pull cleanup roll back in the same transaction",
      (await getWorkItem(db, itemId))?.state === "merge_queue" &&
        (await jobRows(eq(job.queue, "github.close_stopped"))).length === 0,
      (await getWorkItem(db, itemId))?.state,
    );
    await applyWorkCommand(
      db,
      { type: "stop", source: "dashboard", itemId, requestedAt: clock.now() },
      clock.now(),
      undefined,
      { keepPullRequest: true },
    );
    observe(
      "a Stop that keeps the pull request cancels the item and its merge work and leaves the pull request open",
      (await getWorkItem(db, itemId))?.state === "cancelled" &&
        (await jobRows(eq(job.jobKey, "old-merge")))[0]?.status === "cancelled" &&
        (await jobRows(eq(job.queue, "github.close_stopped"))).length === 0 &&
        open &&
        calls.length === 0,
      { calls, joined },
    );
    await enqueueJob(db, {
      queue: JOB_KIND.closeStoppedPull,
      payload: { itemId },
      jobKey: "explicit-close",
      now: clock.now(),
    });
    await current.orchestrator.shutdown();
    current = create();
    await current.jobs.tick();
    observe(
      "a GitHub outage retains durable stopped PR cleanup without failing the item",
      (await getWorkItem(db, itemId))?.state === "cancelled" &&
        (await jobRows(eq(job.queue, "github.close_stopped")))[0]?.status === "pending" &&
        open,
      { calls, open },
    );
    patchFails = false;
    clock.advance(60000);
    await current.jobs.tick();
    observe(
      "restart retries close only the owned Paws PR after remote joining",
      !open &&
        joined >= 2 &&
        (await jobRows(eq(job.queue, "github.close_stopped")))[0]?.status === "done" &&
        calls
          .filter((call) => call.method === "PATCH")
          .every(
            (call) =>
              call.path === "/repos/owner/repo/pulls/7" &&
              JSON.stringify(call.body) === '{"state":"closed"}',
          ),
      { calls, joined },
    );
    observe(
      "cleanup is idempotent when no open PR remains",
      !(await closeStoppedChange(input())),
      calls.length,
    );
    open = true;
    wrongBranch = true;
    const before = calls.filter((call) => call.method === "PATCH").length;
    assert.equal(await closeStoppedChange(input()), false);
    wrongBranch = false;
    wrongFork = true;
    assert.equal(await closeStoppedChange(input()), false);
    wrongFork = false;
    duplicates = true;
    await assert.rejects(closeStoppedChange(input()), /identify/);
    duplicates = false;
    observe(
      "foreign branches, fork repositories and ambiguous PRs never mutate GitHub",
      calls.filter((call) => call.method === "PATCH").length === before,
      calls.slice(-3),
    );
    const controller = new AbortController();
    controller.abort();
    const prior = calls.length;
    await assert.rejects(closeStoppedChange({ ...input(), signal: controller.signal }));
    observe(
      "cancelled cleanup never acquires or sends a GitHub request",
      calls.length === prior,
      calls.length,
    );
    let pending = true;
    const guard = publicationGuard({
      signal: new AbortController().signal,
      onCleanupFailure: () => {},
      isCurrent: async () => !pending,
      async assert() {
        if (pending) throw new Error("Refresh is pending");
      },
    });
    const guarded = guardedGitHub(guard, github, repository);
    await assert.rejects(
      guarded.client.request({
        method: "PATCH",
        path: "/repos/owner/repo/pulls/7",
        token: "synthetic-operation-token",
        body: { state: "closed" },
      }),
    );
    observe(
      "pending authoritative refresh fences mutation at the public publication adapter",
      calls.length === prior,
      calls.length,
    );
    pending = false;
    await guarded.client.request({
      method: "PATCH",
      path: "/repos/owner/repo/pulls/7",
      token: "synthetic-operation-token",
      body: { state: "closed" },
    });
    observe(
      "clearing an unchanged refresh permits the same publication to retry",
      calls.length === prior + 1,
      calls.at(-1),
    );
    const held = await start("PEND-1");
    await setItem(held.id, { state: "merge_queue" });
    waiting.add(held.id);
    const pendingJob = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: held.id },
      jobKey: "pending-refresh-merge",
      now: clock.now(),
    });
    const beforePending = calls.length;
    await current.jobs.tick();
    await current.jobs.tick();
    const successors = await jobRows(
      and(eq(job.jobKey, `merge-blocked:${pendingJob}`), eq(job.status, "pending")),
    );
    const successor = { n: successors.length, runAt: successors[0]?.runAt };
    observe(
      "a blocked merge waits durably without exhausting retry attempts or asking a person",
      successor.n === 1 &&
        successor.runAt === clock.now() + 30000 &&
        (await getWorkItem(db, held.id))?.state === "merge_queue" &&
        calls.length === beforePending,
      { successor, calls: calls.length },
    );
    await applyWorkCommand(db, {
      type: "stop",
      source: "dashboard",
      itemId: held.id,
      requestedAt: clock.now(),
    });
    const cycle = [
      await start("CYC-1", { blockedBy: ["issue-CYC-2"] }),
      await start("CYC-2", { blockedBy: ["issue-CYC-1"] }),
    ];
    const free = await start("FREE-1");
    await current.orchestrator.reconcileExecution();
    await current.orchestrator.reconcileExecution();
    const startJobs = async (id: string) =>
      (await jobRows(and(eq(job.queue, "item.start"), forItem(id), eq(job.status, "pending"))))
        .length;
    const cycleStarts = await Promise.all(cycle.map(({ id }) => startJobs(id)));
    const freeStarts = await startJobs(free.id);
    observe(
      "work that waits for each other never starts while unrelated queued work stays dispatchable",
      cycleStarts.join() === "0,0" && freeStarts === 1 && (await askedQuestions(db)).length === 0,
      { cycleStarts, freeStarts },
    );
    await setItem(free.id, { state: "cancelled" });
    for (const { id } of cycle) await setItem(id, { state: "cancelled" });
    const owned = await start("OWN-1");
    await setItem(owned.id, { state: "merge_queue" });
    ownedBranch = owned.branchName;
    const ownedRun = await insertRun(db, {
      itemId: owned.id,
      kind: "implement",
      agent: "codex",
      status: "ended",
      freshSession: true,
      now: clock.now(),
    });
    await setCurrentRun(db, owned.id, ownedRun.id);
    const mirror = mirrorPath(root, repository.owner, repository.repo);
    await git(["init", "--bare", mirror]);
    const mirrorGit = async (...args: string[]) => (await git(["-C", mirror, ...args])).trim();
    const tree = await mirrorGit("write-tree");
    const commit = (...args: string[]) =>
      mirrorGit(
        "-c",
        "user.name=Paws test",
        "-c",
        "user.email=paws@example.test",
        "commit-tree",
        tree,
        ...args,
      );
    const base = await commit("-m", "Base");
    const head = await commit("-p", base, "-m", "Candidate");
    await mirrorGit("update-ref", candidateRef(owned.key), head);
    await saveCheckpoint(db, owned.id, {
      phase: "merge_queue",
      wipCommit: head,
      baseSha: base,
    });
    mkdirSync(runDir(root, ownedRun.id), { recursive: true });
    writeFileSync(
      join(runDir(root, ownedRun.id), "agent-profile.json"),
      JSON.stringify({
        candidate: { session: "producer", model: "scripted", provider: "fake" },
        profiles: { implementer: { agent: "codex" }, reviewer: { agent: "codex" } },
      }),
    );
    onToken = () => {
      onToken = undefined;
      waiting.add(owned.id);
    };
    const tokenRace = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: owned.id },
      priority: -100,
      now: clock.now(),
    });
    await current.jobs.tick();
    observe(
      "a blocker that opens during token acquisition defers the merge without consuming job retries",
      (await jobRows(eq(job.id, tokenRace)))[0]?.status === "done" &&
        (
          await jobRows(
            and(eq(job.jobKey, `merge-blocked:${tokenRace}`), eq(job.status, "pending")),
          )
        ).length === 1,
      await jobRows(or(eq(job.id, tokenRace), eq(job.jobKey, `merge-blocked:${tokenRace}`))),
    );
    waiting.delete(owned.id);
    mayMerge = async () => {
      mayMerge = undefined;
      await applyWorkItemEvent(db, owned.id, "reverify_requested");
      return false;
    };
    const verifyingRace = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: owned.id },
      priority: -100,
      now: clock.now(),
    });
    await current.jobs.tick();
    observe(
      "a blocked merge retains required verification rather than skipping its successor",
      (await getWorkItem(db, owned.id))?.state === "verifying" &&
        (
          await jobRows(
            and(
              eq(job.jobKey, `merge-blocked:${verifyingRace}`),
              eq(job.queue, JOB_KIND.reverify),
              eq(job.status, "pending"),
            ),
          )
        ).length === 1,
      (await jobRows(eq(job.jobKey, `merge-blocked:${verifyingRace}`)))[0],
    );
    await current.orchestrator.shutdown();
    current = create(async () => ({}));
    const consumers = new Map<string, string>();
    for (const [name, earlierState] of [
      ["LANDED", "merged"],
      ["DROPPED", "cancelled"],
    ] as const) {
      const issueId = `issue-${name}`;
      for (const [suffix, state, result, createdAt] of [
        ["old", earlierState, "Obsolete schema", 1],
        ["new", "merged", "Current schema", 2],
      ] as const) {
        const producer = await start(`${name}-1`, { id: `${issueId}-${suffix}` });
        await setItem(producer.id, { state, createdAt, issueExternalId: issueId });
        if (state !== "merged") continue;
        await confirmFakeMergePg(db, producer.id);
        const run = await insertRun(db, {
          itemId: producer.id,
          kind: "implement",
          agent: "codex",
          status: "ended",
          freshSession: true,
          now: clock.now(),
        });
        await saveRunResult(db, run.id, result, clock.now());
        await setCurrentRun(db, producer.id, run.id);
      }
      consumers.set(name, (await start(`${name}-2`, { blockedBy: [issueId] })).id);
    }
    await current.orchestrator.reconcileExecution();
    const handoff = await current.orchestrator.dependencyHandoff(consumers.get("LANDED")!);
    const readyIds = (
      await db.run((q) =>
        q.all(q.orm.select({ id: q.t.schedulerAdmission.itemId }).from(q.t.schedulerAdmission)),
      )
    ).map((row) => row.id);
    observe(
      "active dependency handoffs and readiness ignore earlier producers of the same issue",
      handoff?.includes("Current schema") === true &&
        !handoff.includes("Obsolete schema") &&
        readyIds.includes(consumers.get("DROPPED")!),
      { handoff, readyIds },
    );
  } finally {
    await current.orchestrator.shutdown();
    server.stop(true);
    await close();
  }
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("Provide a disposable proof directory");
  const observations: unknown[] = [];
  await probePublicationStop(root, (name, passed, observed) => {
    observations.push({ name, passed, observed });
    writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2));
    assert(passed, name);
  });
  console.log(JSON.stringify({ root, observations: observations.length }));
}
