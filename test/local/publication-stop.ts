import assert from "node:assert/strict";
import { and, eq, isNull, like, or, sql, type SQL } from "drizzle-orm";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../../src/core";
import {
  bindLinearSessionTask,
  bindWorkItemRepository,
  enqueueJob,
  ensureLinearSession,
  getWorkItem,
  JobLoop,
  OutboxDispatcher,
  pgSchema,
  recordLinearInstallation,
  saveTaskMode,
  insertRun,
  setCurrentRun,
  saveCheckpoint,
  saveRunResult,
  applyLinearCommand,
  applyWorkItemEvent,
  applyLinearCommandSteps,
  type Q,
} from "../../src/db";
import { boundGitHubHost } from "../../packages/plugin-github/src/host";
import { createFetchGitHubClient } from "../../packages/plugin-github/src/github";
import { closeStoppedChange } from "../../src/loop/close-change";
import { createFakeTracker, createFakeLinearIssueLifecycle } from "../../src/linear";
import { readyItemsSteps, syncItemDependencies } from "../../src/intake";
import { Orchestrator, type OrchestratorOptions } from "../../src/loop";
import { confirmFakeMergePg, workspaceAdmission } from "../fake-workspace";
import { candidateRef, git, mirrorPath, runDir } from "../../src/acp";
import { guardedGitHub } from "../../packages/plugin-github/src/host";
import { publicationGuard } from "../../src/loop/publication";
import { tempStore } from "../pglite";
import { forGitHub } from "../github-repository";

const { job, outbox, question, workItem } = pgSchema;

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
  const cycleNotices = async () =>
    (
      await db.run((q) =>
        q.all(
          q.orm
            .select({ id: outbox.id })
            .from(outbox)
            .where(like(outbox.idempotencyKey, "dependency-cycle:cycle:%")),
        ),
      )
    ).length;
  const cycleQuestions = async (open: boolean) =>
    (
      await db.run((q) =>
        q.all(
          q.orm
            .select({ id: question.id })
            .from(question)
            .where(
              and(
                eq(question.sessionId, "cycle-session"),
                open ? and(eq(question.status, "open"), isNull(question.cancelledAt)) : undefined,
              ),
            ),
        ),
      )
    ).length;
  type ItemRow = typeof workItem.$inferInsert;
  const insertItem = (row: Omit<ItemRow, "linearIdentifier" | "title"> & Partial<ItemRow>) =>
    write((q) =>
      q.orm.insert(q.t.workItem).values({
        linearIdentifier: row.delegationId,
        title: row.delegationId,
        ...row,
      }),
    );
  const specify = (itemId: string, hash: string, present: number) =>
    write((q) =>
      q.orm.insert(q.t.workItemSpecification).values({ itemId, hash, revision: 1, present }),
    );
  const clock = new FakeClock(1000);
  const calls: { method: string; path: string; body: unknown }[] = [];
  let open = true;
  let patchFails = true;
  let wrongBranch = false;
  let wrongFork = false;
  let duplicates = false;
  let branch = "";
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
        if (url.pathname === "/repos/owner/repo/git/ref/heads/paws/own-1")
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
  const pendingEpics = new Set<string>();
  let freshness: OrchestratorOptions["publicationReady"];
  const create = (scheduling?: OrchestratorOptions["scheduling"]) => {
    const jobs = new JobLoop(db, clock);
    const orchestrator = new Orchestrator({
      store: db,
      jobs,
      outbox: new OutboxDispatcher(db, clock),
      clock,
      pawsRoot: root,
      tracker: createFakeTracker(),
      repositories: [repository],
      githubForRepository: forGitHub(() => github),
      admission: workspaceAdmission(db, {
        authority: (delegationId) => !pendingEpics.has(delegationId),
      }),
      publicationReady: (...args) => freshness?.(...args) ?? true,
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
  const refused = async () => ({ state: "refused", message: "Unused" }) as const;
  const { changes } = boundGitHubHost(github, { gitAccess: refused, bot: refused });
  const input = () => ({ changes, repository: "owner/repo", branch });
  try {
    await insertItem({
      id: "item",
      delegationId: "epic",
      linearIssueId: "issue",
      linearIdentifier: "STOP-1",
      title: "Stop",
      state: "merge_queue",
      branchName: "paws/stop-1",
      position: 0,
      createdAt: 1,
      sessionKey: "session",
    });
    await ensureLinearSession(db, {
      sessionId: "session",
      issueId: "issue",
      now: clock.now(),
    });
    await bindLinearSessionTask(db, "session", "epic");
    await bindWorkItemRepository(db, "item", repository);
    branch = (await getWorkItem(db, "item"))!.branchName;
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "item" },
      jobKey: "old-merge",
      now: clock.now(),
    });
    await assert.rejects(
      db.transaction(function* (q) {
        yield* applyLinearCommandSteps(q, {
          type: "stop",
          source: "dashboard",
          itemId: "item",
          requestedAt: clock.now(),
        });
        throw new Error("Rollback Stop");
      }),
    );
    observe(
      "canonical Stop and pull cleanup roll back in the same transaction",
      (await getWorkItem(db, "item"))?.state === "merge_queue" &&
        (await jobRows(eq(job.queue, "github.close_stopped"))).length === 0,
      (await getWorkItem(db, "item"))?.state,
    );
    await current.orchestrator.onLinearEvent({
      dedupeKey: "stop",
      deliveryId: null,
      source: "webhook",
      action: "prompted",
      sessionId: "session",
      issueId: "issue",
      activityId: "stop-activity",
      actorId: "verified-member",
      body: null,
      signal: "stop",
      updatedAtMs: clock.now(),
      payload: "{}",
    });
    observe(
      "a Linear Stop pauses the item, cancels canonical merge work and leaves the pull request open",
      (await getWorkItem(db, "item"))?.state === "paused" &&
        (await jobRows(eq(job.jobKey, "old-merge")))[0]?.status === "cancelled" &&
        (await jobRows(eq(job.queue, "github.close_stopped"))).length === 0 &&
        open &&
        calls.length === 0,
      { calls, joined },
    );
    await applyLinearCommand(
      db,
      { type: "stop", source: "dashboard", itemId: "item", requestedAt: clock.now() },
      clock.now(),
      undefined,
      { keepPullRequest: true },
    );
    await enqueueJob(db, {
      queue: JOB_KIND.closeStoppedPull,
      payload: { itemId: "item" },
      jobKey: "explicit-close",
      now: clock.now(),
    });
    await current.orchestrator.shutdown();
    current = create();
    await current.jobs.tick();
    observe(
      "a GitHub outage retains durable stopped PR cleanup without failing the item",
      (await getWorkItem(db, "item"))?.state === "cancelled" &&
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
    await insertItem({
      id: "pending-item",
      delegationId: "pending",
      linearIssueId: "pending",
      linearIdentifier: "PEND-1",
      title: "Pending",
      state: "merge_queue",
      branchName: "paws/pending",
      position: 0,
      createdAt: 1,
      sessionKey: "pending-session",
    });
    await ensureLinearSession(db, { sessionId: "pending-session", issueId: "pending" });
    await bindLinearSessionTask(db, "pending-session", "pending");
    await bindWorkItemRepository(db, "pending-item", repository);
    pendingEpics.add("pending");
    const pendingJob = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "pending-item" },
      jobKey: "pending-refresh-merge",
      now: clock.now(),
    });
    const beforePending = calls.length;
    await current.jobs.tick();
    await current.jobs.tick();
    const successors = await jobRows(
      and(eq(job.jobKey, `merge-reconciliation:${pendingJob}`), eq(job.status, "pending")),
    );
    const successor = { n: successors.length, runAt: successors[0]?.runAt };
    observe(
      "production merge waits durably without exhausting retry attempts or asking a person",
      successor.n === 1 &&
        successor.runAt === clock.now() + 30000 &&
        (await getWorkItem(db, "pending-item"))?.state === "merge_queue" &&
        calls.length === beforePending,
      { successor, calls: calls.length },
    );
    current.orchestrator.applyDelegationChanges({
      delegationId: "pending",
      sessionId: "pending-session",
      addedItemIds: [],
      removedItemIds: [],
      specChangedItemIds: [],
      canceledItemIds: [],
      parentCanceled: true,
    });
    for (const [position, id] of ["a", "b", "free"].entries()) {
      await insertItem({
        id: `cycle-${id}`,
        delegationId: "cycle",
        linearIssueId: id,
        linearIdentifier: id,
        title: id,
        state: "queued",
        branchName: `paws/${id}`,
        position,
        createdAt: 1,
        sessionKey: "cycle-session",
        brief: {
          issue: {
            source: "linear",
            issueId: id,
            identifier: id,
            title: id,
            description: null,
            acceptanceCriteria: null,
          },
          epic: {
            source: "linear",
            issueId: "cycle-parent",
            identifier: "CYC-1",
            title: "Cycle",
            description: null,
            acceptanceCriteria: null,
          },
        },
      });
      await saveTaskMode(db, `cycle-${id}`, "code");
    }
    await write((q) =>
      q.orm.insert(q.t.workspace).values({
        id: "cycle-workspace",
        linearOrganizationId: "cycle-org",
        name: "Cycle workspace",
        createdAt: 1,
      }),
    );
    await ensureLinearSession(db, {
      sessionId: "cycle-session",
      issueId: "cycle-parent",
      organizationId: "cycle-org",
      appUserId: "cycle-app",
      creatorId: "cycle-human",
    });
    await bindLinearSessionTask(db, "cycle-session", "cycle");
    await recordLinearInstallation(db, {
      sessionId: "cycle-session",
      organizationId: "cycle-org",
      oauthClientId: "cycle-client",
      appUserId: "cycle-app",
      teamId: "cycle-team",
      observedAtMs: clock.now(),
    });
    const cycleTracker = createFakeTracker();
    cycleTracker.deps.set("cycle-parent", [
      { blockerLinearIssueId: "a", blockedLinearIssueId: "b" },
      { blockerLinearIssueId: "b", blockedLinearIssueId: "a" },
    ]);
    const ownership = {
      teamId: "cycle-team",
      stateType: "started",
      assigneeId: "cycle-human",
      delegateId: "cycle-app",
    };
    const lifecycle = createFakeLinearIssueLifecycle({ id: "a", ...ownership });
    lifecycle.issues.set("b", { id: "b", ...ownership });
    for (const itemId of ["cycle-a", "cycle-b", "cycle-free"])
      await syncItemDependencies(db, {
        itemId,
        workspaceId: "cycle-workspace",
        expectedGeneration: (
          await db.run((q) => readyItemsSteps(q, { itemId, workspaceId: "cycle-workspace" }))
        ).generation,
        tracker: cycleTracker,
        lifecycle,
      });
    await current.orchestrator.reconcileExecution();
    await current.orchestrator.reconcileExecution();
    const cycleQuestion = await cycleNotices();
    const openQuestions = await cycleQuestions(true);
    const freeJob = (
      await jobRows(
        and(eq(job.queue, "item.start"), forItem("cycle-free"), eq(job.status, "pending")),
      )
    ).length;
    observe(
      "authoritative cycles notice once while unaffected queued work remains dispatchable",
      cycleQuestion === 1 && openQuestions === 0 && freeJob === 1,
      { cycleQuestion, openQuestions, freeJob },
    );
    await current.orchestrator.reconcileExecution();
    observe(
      "a cycle notice stays one-shot and does not open a stall question",
      (await cycleNotices()) === 1 && (await cycleQuestions(true)) === 0,
      { n: await cycleQuestions(false) },
    );
    for (const [delegationId, oldState, newState] of [
      ["restored", "cancelled", "queued"],
      ["all-removed", "cancelled", null],
      ["delivered-history", "merged", "cancelled"],
    ] as const) {
      for (const [suffix, state, present] of [
        ["old", oldState, 0],
        ...(newState ? [["new", newState, 1] as const] : []),
      ] as const) {
        await insertItem({
          id: `${delegationId}-${suffix}`,
          delegationId,
          linearIssueId: `${delegationId}-issue`,
          state,
          branchName: `paws/${delegationId}-${suffix}`,
          position: 0,
          createdAt: 1,
        });
        await specify(`${delegationId}-${suffix}`, suffix, present);
      }
    }
    await write((q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "cancelled" })
        .where(eq(q.t.workItem.id, "cycle-free")),
    );
    pendingEpics.add("all-removed");
    await current.orchestrator.reconcileExecution();
    const restored = (await jobRows(and(forItem("restored-new"), eq(job.status, "pending"))))
      .length;
    observe(
      "restored child dispatch ignores archived history while refresh holds empty epics",
      restored === 1 &&
        (await getWorkItem(db, "all-removed-old"))?.state === "cancelled" &&
        (await getWorkItem(db, "restored-old"))?.state === "cancelled",
      { restored },
    );
    pendingEpics.delete("all-removed");
    await current.orchestrator.reconcileExecution();
    const outcomes = [
      (await getWorkItem(db, "all-removed-old"))?.state,
      (await getWorkItem(db, "delivered-history-old"))?.state,
      (await getWorkItem(db, "delivered-history-new"))?.state,
    ];
    observe(
      "all removed work stays cancelled and delivered history stays terminal",
      JSON.stringify(outcomes) === JSON.stringify(["cancelled", "merged", "cancelled"]),
      outcomes,
    );
    await insertItem({
      id: "owned-refresh-item",
      delegationId: "owned-refresh",
      linearIssueId: "owned-refresh",
      linearIdentifier: "OWN-1",
      title: "Owned",
      state: "merge_queue",
      branchName: "paws/owned-refresh",
      position: 0,
      createdAt: 1,
      sessionKey: "owned-refresh-session",
    });
    await ensureLinearSession(db, {
      sessionId: "owned-refresh-session",
      issueId: "owned-refresh",
    });
    await bindLinearSessionTask(db, "owned-refresh-session", "owned-refresh");
    await bindWorkItemRepository(db, "owned-refresh-item", repository);
    const ownedRun = await insertRun(db, {
      itemId: "owned-refresh-item",
      kind: "implement",
      agent: "codex",
      status: "ended",
      freshSession: true,
      now: clock.now(),
    });
    await setCurrentRun(db, "owned-refresh-item", ownedRun.id);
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
    await mirrorGit("update-ref", candidateRef("OWN-1"), head);
    await saveCheckpoint(db, "owned-refresh-item", {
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
    freshness = async (itemId) => !pendingEpics.has((await getWorkItem(db, itemId))!.delegationId);
    onToken = () => {
      onToken = undefined;
      pendingEpics.add("owned-refresh");
    };
    const tokenRace = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "owned-refresh-item" },
      priority: -100,
      now: clock.now(),
    });
    await current.jobs.tick();
    observe(
      "a refresh arriving during token acquisition defers without consuming job retries",
      (await jobRows(eq(job.id, tokenRace)))[0]?.status === "done" &&
        (
          await jobRows(
            and(eq(job.jobKey, `merge-reconciliation:${tokenRace}`), eq(job.status, "pending")),
          )
        ).length === 1,
      await jobRows(or(eq(job.id, tokenRace), eq(job.jobKey, `merge-reconciliation:${tokenRace}`))),
    );
    pendingEpics.delete("owned-refresh");
    freshness = async () => {
      await applyWorkItemEvent(db, "owned-refresh-item", "reverify_requested");
      return false;
    };
    const verifyingRace = await enqueueJob(db, {
      queue: JOB_KIND.merge,
      payload: { itemId: "owned-refresh-item" },
      priority: -100,
      now: clock.now(),
    });
    await current.jobs.tick();
    observe(
      "pending reconciliation retains required verification rather than skipping its successor",
      (await getWorkItem(db, "owned-refresh-item"))?.state === "verifying" &&
        (
          await jobRows(
            and(
              eq(job.jobKey, `merge-reconciliation:${verifyingRace}`),
              eq(job.queue, JOB_KIND.reverify),
              eq(job.status, "pending"),
            ),
          )
        ).length === 1,
      (await jobRows(eq(job.jobKey, `merge-reconciliation:${verifyingRace}`)))[0],
    );
    await applyWorkItemEvent(db, "owned-refresh-item", "closeout_accepted");
    let shared: Promise<void> | undefined;
    let callerAborted = false;
    let joinedRefresh = false;
    const beforeOwned = calls.length;
    freshness = async (itemId, phase, signal, candidate) => {
      assert.equal(itemId, "owned-refresh-item");
      assert.equal(phase, "publish");
      assert.equal(candidate?.sha, head);
      assert(signal);
      const waiter = new Promise<never>((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => {
            callerAborted = true;
            reject(signal.reason);
          },
          { once: true },
        ),
      );
      shared = Promise.resolve().then(async () => {
        const change = {
          delegationId: "owned-refresh",
          sessionId: "owned-refresh-session",
          addedItemIds: [],
          removedItemIds: [],
          canceledItemIds: [],
          specChangedItemIds: ["owned-refresh-item"],
          parentCanceled: false,
        };
        current.orchestrator.applyDelegationChanges(change);
        await current.orchestrator.finishDelegationChanges(change);
        joinedRefresh = true;
      });
      return waiter;
    };
    await enqueueJob(db, {
      queue: JOB_KIND.merge,
      priority: 0,
      payload: { itemId: "owned-refresh-item" },
      jobKey: "owned-refresh-merge",
      now: clock.now(),
    });
    await current.jobs.tick();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        shared,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("Owned refresh did not join")), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    observe(
      "criteria invalidation aborts an owned publication freshness waiter before joining its job",
      callerAborted &&
        joinedRefresh &&
        (await getWorkItem(db, "owned-refresh-item"))?.state === "queued" &&
        calls
          .slice(beforeOwned)
          .every(
            ({ method, path }) =>
              method === "GET" && path === "/repos/owner/repo/git/ref/heads/paws/own-1",
          ),
      {
        callerAborted,
        joinedRefresh,
        item: (await getWorkItem(db, "owned-refresh-item"))?.state,
        calls: calls.length,
      },
    );
    await current.orchestrator.shutdown();
    current = create(async () => ({}));
    for (const [delegationId, retiredState] of [
      ["handoff-history", "merged"],
      ["cancelled-history", "cancelled"],
    ] as const) {
      for (const [suffix, state, present] of [
        ["old", retiredState, 0],
        ["new", "merged", 1],
        ["consumer", "queued", 1],
      ] as const) {
        const itemId = `${delegationId}-${suffix}`;
        const issueId = suffix === "consumer" ? itemId : `${delegationId}-issue`;
        await insertItem({
          id: itemId,
          delegationId,
          linearIssueId: issueId,
          linearIdentifier: itemId,
          title: itemId,
          state,
          branchName: `paws/${itemId}`,
          position: 0,
          createdAt: 1,
        });
        await specify(itemId, "version", present);
        if (state === "merged") {
          await confirmFakeMergePg(db, itemId);
          const producer = await insertRun(db, {
            itemId,
            kind: "implement",
            agent: "codex",
            status: "ended",
            freshSession: true,
            now: clock.now(),
          });
          await saveRunResult(
            db,
            producer.id,
            suffix === "old" ? "Obsolete schema" : "Current schema",
            clock.now(),
          );
          await setCurrentRun(db, itemId, producer.id);
        }
      }
      await write((q) =>
        q.orm.insert(q.t.workDependency).values({
          blockerKind: "linear",
          blockerRef: `${delegationId}-issue`,
          blockedKind: "linear",
          blockedRef: `${delegationId}-consumer`,
        }),
      );
    }
    await current.orchestrator.reconcileExecution();
    const handoff = await current.orchestrator.dependencyHandoff("handoff-history-consumer");
    const readyIds = (
      await db.run((q) =>
        q.all(q.orm.select({ id: q.t.schedulerAdmission.itemId }).from(q.t.schedulerAdmission)),
      )
    ).map((row) => row.id);
    observe(
      "active dependency handoffs and readiness ignore archived producers sharing the Linear issue",
      handoff?.includes("Current schema") === true &&
        !handoff.includes("Obsolete schema") &&
        readyIds.includes("cancelled-history-consumer"),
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
