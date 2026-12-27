import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { FakeScript } from "../src/acp/testing/script";
import { JOB_KIND, journal, setJournalSink, systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, getPushOutage, listJobs, type Db } from "../src/db";
import { defaultGitExec, GitCommandError, type GitExec } from "../src/git";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { emptyReview, githubClient, repoLayout, stateOfPg, writeOk } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const DENIED =
  "remote: Permission to pmdroid/paws-demo.git denied to paws-helper[bot].\nfatal: unable to access 'https://github.com/pmdroid/paws-demo.git/': The requested URL returned error: 403";
const WORKFLOWS =
  "To https://github.com/pmdroid/paws-demo.git\n ! [remote rejected] HEAD -> paws/eng-9 (refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission)\nerror: failed to push some refs to 'https://github.com/pmdroid/paws-demo.git'";

test("a push GitHub denies to the App holds the candidate push and merges once pushes work", async () => {
  const run = await delegate(DENIED);
  try {
    await run.until(async () => (await getPushOutage(run.db, "pmdroid/paws-demo")) !== null);
    await run.until(
      () => run.refusals >= 3,
      () => run.probeNow(),
    );
    expect(await stateOfPg(run.db, "ENG-9"), await run.detail()).toBe("merge_queue");
    expect(run.progress("elicitation"), await run.detail()).toEqual([]);
    expect(run.progress("error"), await run.detail()).toEqual([]);
    const merge = (await listJobs(run.db)).find((job) => job.queue === JOB_KIND.merge)!;
    expect(merge.status, await run.detail()).toBe("pending");
    expect(merge.attempts, await run.detail()).toBe(0);
    expect(merge.payload).toMatchObject({ mergeWait: { reason: "push_outage" } });
    expect(await getPushOutage(run.db, "pmdroid/paws-demo")).toMatchObject({
      lastError: DENIED,
      installationUrl: "https://github.com/settings/installations/2",
    });

    run.refuse(null);
    await run.probeNow();
    await run.until(async () => (await stateOfPg(run.db, "ENG-9")) === "merged");
    expect(await getPushOutage(run.db, "pmdroid/paws-demo")).toBeNull();
    expect(run.progress("elicitation"), await run.detail()).toEqual([]);
    expect(run.progress("error"), await run.detail()).toEqual([]);
    expect(run.journaled.filter((line) => line.startsWith("push outage on "))).toEqual([
      expect.stringMatching(/^push outage on pmdroid\/paws-demo: /),
      "push outage on pmdroid/paws-demo ended",
    ]);
  } finally {
    await run.cleanup();
  }
}, 120_000);

test("a refusal for the workflows permission is no push outage and fails the item as before", async () => {
  const run = await delegate(WORKFLOWS);
  try {
    await run.until(
      async () => (await stateOfPg(run.db, "ENG-9")) === "failed",
      () => pendingMerge(run.db, { maxAttempts: 2 }),
    );
    expect(await getPushOutage(run.db, "pmdroid/paws-demo")).toBeNull();
    expect(run.progress("elicitation"), await run.detail()).toEqual([]);
    expect(run.progress("error").join("\n"), await run.detail()).toContain(
      'it lacks the "workflows" permission needed to push a change to .github/workflows/ci.yml',
    );
  } finally {
    await run.cleanup();
  }
}, 120_000);

async function delegate(refusal: string) {
  const layout = await repoLayout("paws-push-outage-");
  const tracker = createFakeTracker([
    {
      linearIssueId: "outage",
      identifier: "ENG-9",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, systemClock);
  let refused: string | null = refusal;
  let refusals = 0;
  const git = defaultGitExec();
  const gitExec: GitExec = async (args, options) => {
    if (args.includes("push") && refused !== null) {
      refusals += 1;
      throw new GitCommandError(args, refused);
    }
    return git(args, options);
  };
  let sequence = 0;
  const journaled: string[] = [];
  const restoreJournal = setJournalSink((line) => journaled.push(line));
  const client = githubClient(layout.bare, createFakeGitHub());
  const orchestrator = attachOrchestrator({
    journal,
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    publicationGitExec: gitExec,
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client,
    })),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `outage-${sequence}.json`);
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
  await orchestrator.onLinearEvent(linearEvent());
  const progress = (kind: string) =>
    tracker.progress.filter((update) => update.kind === kind).map((update) => update.body);
  return {
    db,
    journaled,
    get refusals() {
      return refusals;
    },
    refuse(next: string | null) {
      refused = next;
    },
    probeNow: () => pendingMerge(db, { runAt: 0 }),
    progress,
    async until(done: () => boolean | Promise<boolean>, each?: () => Promise<void>) {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline && !(await done())) {
        await each?.();
        if ((await jobs.tick()) === null) {
          await outbox.tick();
          await Bun.sleep(25);
        }
      }
      while ((await outbox.tick()).length > 0) await outbox.idle();
      expect(await done(), await this.detail()).toBe(true);
    },
    detail: async () =>
      JSON.stringify({
        state: await stateOfPg(db, "ENG-9"),
        jobs: (await listJobs(db)).map(
          (job) => `${job.queue}:${job.status}:${job.lastError ?? ""}`,
        ),
        progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
      }),
    async cleanup() {
      await orchestrator.shutdown().catch(() => undefined);
      restoreJournal();
      await close();
      await layout.cleanup();
    },
  };
}

function pendingMerge(db: Db, set: { maxAttempts?: number; runAt?: number }): Promise<void> {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.job)
        .set(set)
        .where(and(eq(q.t.job.queue, JOB_KIND.merge), eq(q.t.job.status, "pending"))),
    ),
  );
}

function linearEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:outage",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "outage",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}
