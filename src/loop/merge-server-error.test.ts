import { fixtureRepositoryConfig } from "../../test/fixture-agents";
import { type GitHubClient } from "../../test/github-fixture";
import { CodeHostError, createFakeCodeHost } from "../plugins";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock, JOB_KIND } from "../core";
import {
  JobLoop,
  OutboxDispatcher,
  beginImplementRun,
  bindWorkItemRepository,
  enqueueJob,
  enterMergeQueue,
  getJob,
  getWorkItem,
  insertQueuedItem,
  listJobs,
  listRebaseReturns,
  recordItemPullRequest,
  recordItemPullRequestSteps,
  recordRebaseReturn,
  syncSteps,
} from "../db";
import { HostReadError, MergeCallError, REBASE_CONFLICT_INSTRUCTION } from "../merge";
import { findOpenQuestion } from "../questions";
import { Orchestrator } from "./orchestrator";
import { tempStore } from "../../test/pglite";
import { forGitHub } from "../../test/github-repository";

const HEAD = "6496aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = "c0ffee0000000000000000000000000000000000";

async function fixture(mergeable: boolean | null) {
  const root = await mkdtemp(join(tmpdir(), "paws-merge-server-error-"));
  const { db, close } = await tempStore();
  const clock = new FakeClock(1_000);
  const reads: string[] = [];
  const lines: string[] = [];
  const jobs = new JobLoop(db, clock);
  const orchestrator = new Orchestrator({
    readRepositoryConfig: fixtureRepositoryConfig,
    store: db,
    clock,
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    pawsRoot: root,
    journal: (line) => lines.push(line),
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: "unused",
      tokenProvider: { mode: "token", tokenFor: async () => "fake-token" },
      client: {
        request: async (req: Parameters<GitHubClient["request"]>[0]) => {
          reads.push(`${req.method} ${req.path}`);
          return {
            status: 200,
            body: {
              state: "open",
              mergeable,
              mergeable_state: mergeable === false ? "dirty" : mergeable ? "clean" : "unknown",
              head: { sha: HEAD },
            },
          };
        },
      },
    })),
  });
  orchestrator["fetchUpstreamMain"] = async () => MAIN;
  await insertQueuedItem(db, { id: "DEP-661", sessionKey: "ses-1", now: clock.now() });
  await bindWorkItemRepository(db, "DEP-661", {
    owner: "acme",
    repo: "monorepo",
    remoteUrl: "https://github.com/acme/monorepo.git",
  });
  await beginImplementRun(db, "DEP-661", clock.now());
  await enterMergeQueue(db, "DEP-661", {
    phase: "merge_queue",
    baseSha: MAIN,
    wipCommit: HEAD,
  });
  await recordItemPullRequest(db, {
    itemId: "DEP-661",
    pullNumber: 6496,
    pullUrl: "https://github.com/acme/monorepo/pull/6496",
    openedAt: clock.now(),
  });
  const context = {
    signal: new AbortController().signal,
    isCurrent: async () => true,
    isCurrentSteps: () => syncSteps(() => true),
    extendLease: async () => true,
  };
  return {
    db,
    reads,
    lines,
    failed: (failure: number | Error) =>
      orchestrator["sendBackAfterServerError"](
        { itemId: "DEP-661" },
        typeof failure === "number"
          ? new CodeHostError(
              failure >= 500 ? "unavailable" : "refused",
              `GitHub HTTP ${failure}`,
              {
                status: failure,
              },
            )
          : failure,
        context,
      ),
    draftPass: async () => {
      const { plugin, context: owner, connection, remote, repository } = createFakeCodeHost();
      const host = plugin.host(owner, connection);
      remote.branches.set("paws/DEP-661", HEAD);
      const text = { title: "", body: "", base: "main", expectedHead: HEAD };
      await host.changes.open({ repository, branch: "paws/DEP-661", draft: true, ...text });
      remote.conflict = true;
      const { number } = remote.changes[0]!.ref;
      await db.transaction((q) =>
        recordItemPullRequestSteps(q, {
          ...{ itemId: "DEP-661", pullNumber: number, pullUrl: "", draft: 1, openedAt: 1_000 },
          published: { head: HEAD, line: "" },
        }),
      );
      const published = {
        ...{ host, head: HEAD, change: { repository, number } },
        repository: { owner: "acme", repo: "monorepo" },
        signal: new AbortController().signal,
      };
      orchestrator["publishForMerge"] = async () => published as never;
      const id = await enqueueJob(db, {
        queue: JOB_KIND.merge,
        payload: { itemId: "DEP-661" },
        now: clock.now(),
      });
      return orchestrator["merge"]((await getJob(db, id))!);
    },
    mergePass: async (error: Error) => {
      orchestrator["mergeAttempt"] = async () => {
        throw error;
      };
      const id = await enqueueJob(db, {
        queue: JOB_KIND.merge,
        payload: { itemId: "DEP-661" },
        now: clock.now(),
      });
      await jobs.tick();
      return (await getJob(db, id))!;
    },
    resumes: async () => (await listJobs(db)).filter((job) => job.queue === JOB_KIND.resume),
    cleanup: async () => {
      await orchestrator.shutdown();
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a merge attempt that gets HTTP 500 on a conflicting pull request goes back to rebase", async () => {
  const f = await fixture(false);
  try {
    expect(await f.failed(500)).toBe(true);
    expect(f.reads).toEqual(["GET /repos/acme/monorepo/pulls/6496"]);
    expect((await getWorkItem(f.db, "DEP-661"))?.state).not.toBe("merge_queue");
    const [resume] = await f.resumes();
    const payload = resume?.payload as { reason: string; handoff: string };
    expect(payload.reason).toBe("conflict");
    expect(payload.handoff.startsWith(REBASE_CONFLICT_INSTRUCTION)).toBe(true);
    expect(payload.handoff).toContain("git reset --soft $(git merge-base HEAD origin/main)");
    expect(await listRebaseReturns(f.db, "DEP-661", 0)).toMatchObject([
      { base: MAIN, reason: "merge" },
    ]);
    expect(f.lines.filter((line) => line.includes("conflicts with main"))).toEqual([
      `item DEP-661 merge attempt got GitHub HTTP 500; pull request #6496 at ${HEAD.slice(0, 7)}: the pull request conflicts with main. Sent back to the agent to rebase.`,
    ]);
  } finally {
    await f.cleanup();
  }
});

test("an HTTP 500 on a conflicting pull request with the rebase budget spent asks", async () => {
  const f = await fixture(false);
  try {
    for (let spent = 0; spent < 3; spent++)
      await recordRebaseReturn(f.db, {
        itemId: "DEP-661",
        jobId: 900 + spent,
        candidate: `earlier-${spent}`,
        reason: "merge",
        base: MAIN,
        files: null,
        recordedAt: 1_000,
      });
    expect(await f.failed(500)).toBe(true);
    expect(await f.resumes()).toEqual([]);
    expect((await getWorkItem(f.db, "DEP-661"))?.state).toBe("awaiting_input");
    expect(await findOpenQuestion(f.db, "ses-1")).toMatchObject({
      reason: "rebase_budget_spent",
    });
  } finally {
    await f.cleanup();
  }
});

test("a draft that conflicts with main goes back to rebase, though no CI ran on it", async () => {
  const f = await fixture(false);
  try {
    expect(await f.draftPass()).toEqual({ kind: "returned" });
    expect((await f.resumes())[0]?.payload).toMatchObject({ reason: "conflict" });
    expect((await getWorkItem(f.db, "DEP-661"))?.state).not.toBe("merge_queue");
  } finally {
    await f.cleanup();
  }
});

test.each([
  ["with the rebase budget spent", 3, "earlier", "rebase_budget_spent"],
  ["that came back from its rebase unchanged", 1, HEAD, "merge_help"],
])("a conflicting draft %s asks", async (_, returns, candidate, reason) => {
  const f = await fixture(false);
  try {
    for (let spent = 0; spent < returns; spent++)
      await recordRebaseReturn(f.db, {
        ...{ itemId: "DEP-661", jobId: 900 + spent, candidate, reason: "merge" },
        ...{ base: MAIN, files: null, recordedAt: 1_000 },
      });
    expect(await f.draftPass()).toEqual({ kind: "asked" });
    expect(await f.resumes()).toEqual([]);
    expect((await getWorkItem(f.db, "DEP-661"))?.state).toBe("awaiting_input");
    expect(await findOpenQuestion(f.db, "ses-1")).toMatchObject({ reason });
  } finally {
    await f.cleanup();
  }
});

test.each([true, null])(
  "a 502 on a pull request whose mergeable is %p keeps the retry",
  async (merges) => {
    const f = await fixture(merges);
    try {
      expect(await f.failed(502)).toBe(false);
      expect(f.reads).toHaveLength(1);
      expect(await f.resumes()).toEqual([]);
      expect((await getWorkItem(f.db, "DEP-661"))?.state).toBe("merge_queue");
    } finally {
      await f.cleanup();
    }
  },
);

test("a 4xx does not read the pull request", async () => {
  const f = await fixture(false);
  try {
    expect(await f.failed(422)).toBe(false);
    expect(f.reads).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("a merge call the code host answered with a server error goes back to rebase on a conflict", async () => {
  const f = await fixture(false);
  try {
    expect(await f.failed(new MergeCallError("GitHub answered with a server error"))).toBe(true);
    expect((await f.resumes())[0]?.payload).toMatchObject({ reason: "conflict" });
  } finally {
    await f.cleanup();
  }
});

test("a merge call that was rate limited does not read the pull request", async () => {
  const f = await fixture(false);
  try {
    expect(await f.failed(new MergeCallError("GitHub rate limited Paws", 60_000))).toBe(false);
    expect(f.reads).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test.each([
  ["a read with no answer", new HostReadError("GitHub gave no answer"), 300_000],
  ["a merge call with no answer", new MergeCallError("GitHub gave no answer"), 300_000],
  [
    "a plugin rate limit",
    new CodeHostError("rate_limited", "GitHub rate limited Paws", {
      status: 403,
      retryAtMs: 601_000,
    }),
    600_000,
  ],
  ["a rate-limited read", new HostReadError("GitHub rate limited Paws", 600_000), 600_000],
  ["a rate-limited merge call", new MergeCallError("GitHub rate limited Paws", 600_000), 600_000],
])("%s parks the merge without spending an attempt", async (_, error, waitMs) => {
  const f = await fixture(true);
  try {
    const job = await f.mergePass(error);
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    expect(job.runAt).toBeGreaterThanOrEqual(1_000 + waitMs);
    expect(job.runAt).toBeLessThanOrEqual(1_000 + waitMs + 60_000);
    expect((await getWorkItem(f.db, "DEP-661"))?.state).toBe("merge_queue");
  } finally {
    await f.cleanup();
  }
});
