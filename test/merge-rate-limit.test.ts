import { askedQuestions, attachTestWork, postedTexts, type TestIssue } from "./start-work";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { FakeScript } from "../src/acp/testing/script";
import { JOB_KIND, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, listJobs, type Db, type SessionActivityKind } from "../src/db";
import { createFakeGitHub, createFetchGitHubClient } from "../packages/plugin-github/src/github";
import { emptyReview, githubClient, repoLayout, stateOfPg, writeOk } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { forGitHub } from "./github-repository";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const RESET_AT = Math.ceil((Date.now() + 20 * 60_000) / 1000) * 1000;
const SPENT = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(RESET_AT / 1000) };

test.each([
  ["a branch read", "/git/ref/heads/", 12],
  ["the squash", "/merge", 3],
] as const)(
  "%s GitHub rate-limits waits for the reset without spending attempts, then merges",
  async (_, target, times) => {
    const run = await runWork(SPENT, times, target);
    try {
      const clock = new Date(RESET_AT).toISOString().slice(11, 16);
      let checked = 0;
      await run.until(
        async () => (await stateOfPg(run.db, "ENG-11")) === "merged",
        async () => {
          if (run.injected === checked) return;
          checked = run.injected;
          const merge = (await listJobs(run.db)).find(
            (job) => job.queue === JOB_KIND.merge && job.status === "pending",
          );
          expect(merge, await run.detail()).toMatchObject({
            attempts: 0,
            payload: {
              mergeWait: {
                reason: "rate_limit",
                message: `Waiting for GitHub's API rate limit to reset at ${clock} UTC`,
              },
            },
          });
          expect(merge!.runAt).toBeGreaterThanOrEqual(RESET_AT + 30_000);
          expect(merge!.runAt).toBeLessThan(RESET_AT + 90_000);
          await pendingMerge(run.db, { runAt: 0 });
        },
      );
      expect(run.injected).toBe(times);
      expect(await run.progress("error"), await run.detail()).toEqual([]);
      expect(await askedQuestions(run.db), await run.detail()).toEqual([]);
    } finally {
      await run.cleanup();
    }
  },
  150_000,
);

test("ten merge failures that are not a spent rate limit still fail the item", async () => {
  const run = await runWork({ ...SPENT, "x-ratelimit-remaining": "40" }, Infinity);
  try {
    await run.until(async () => (await stateOfPg(run.db, "ENG-11")) === "failed");
    expect(run.injected).toBe(10);
    const errors = await run.progress("error");
    expect(errors.length, await run.detail()).toBe(1);
    expect(errors[0]).toStartWith(
      "Stopped after 10 attempts. GitHub HTTP 403: API rate limit exceeded for installation ID 2.",
    );
  } finally {
    await run.cleanup();
  }
}, 150_000);

async function runWork(headers: Record<string, string>, times: number, target = "/git/ref/heads/") {
  const layout = await repoLayout("paws-merge-rate-limit-");
  const issues: TestIssue[] = [
    {
      id: "limited",
      identifier: "ENG-11",
      title: "Write ok.txt",
      description: null,
    },
  ];
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, systemClock);
  const client = githubClient(layout.bare, createFakeGitHub());
  const limited = createFetchGitHubClient(
    async () =>
      new Response(JSON.stringify({ message: "API rate limit exceeded for installation ID 2" }), {
        status: 403,
        headers,
      }),
  );
  let remaining = times;
  let injected = 0;
  let sequence = 0;
  const orchestrator = attachTestWork({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    issues,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: {
        async request(req) {
          if (
            remaining > 0 &&
            req.path.includes(target) &&
            (await stateOfPg(db, "ENG-11")) === "merge_queue"
          ) {
            remaining -= 1;
            injected += 1;
            return limited.request(req);
          }
          return client.request(req);
        },
      },
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `limited-${sequence}.json`);
      const steps: FakeScript["steps"] =
        input.purpose === "implement"
          ? [writeOk(input.worktree), { type: "end" }]
          : emptyReview().steps;
      writeFileSync(
        scriptPath,
        JSON.stringify({
          model: input.role === "reviewer" ? "test-codex-model" : "test-claude-model",
          steps,
        }),
      );
      return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
    },
  });
  await orchestrator.startIssue();
  const detail = async () =>
    JSON.stringify({
      state: await stateOfPg(db, "ENG-11"),
      jobs: (await listJobs(db)).map(
        (job) => `${job.queue}:${job.status}:${job.attempts}:${job.lastError ?? ""}`,
      ),
      progress: (await postedTexts(db)).map((update) => `${update.kind}: ${update.body}`),
    });
  return {
    db,
    get injected() {
      return injected;
    },
    progress: async (kind: SessionActivityKind) =>
      (await postedTexts(db, kind)).map((update) => update.body),
    detail,
    async until(done: () => Promise<boolean>, each?: () => Promise<void>) {
      await waitFor(
        async () => {
          await each?.();
          if ((await jobs.tick()) === null) await outbox.tick();
          return done();
        },
        { timeoutMs: 120_000, what: "the item to settle", observe: detail },
      );
      while ((await outbox.tick()).length > 0) await outbox.idle();
    },
    async cleanup() {
      await orchestrator.shutdown().catch(() => undefined);
      await close();
      await layout.cleanup();
    },
  };
}

function pendingMerge(db: Db, set: { runAt: number }): Promise<void> {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.job)
        .set(set)
        .where(and(eq(q.t.job.queue, JOB_KIND.merge), eq(q.t.job.status, "pending"))),
    ),
  );
}
