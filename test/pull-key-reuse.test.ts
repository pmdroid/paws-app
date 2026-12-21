import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import type { FakeScript } from "../src/acp/testing/script";
import { JOB_KIND, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  listJobs,
  listWorkItemEventRows,
  listWorkItems,
  type Db,
} from "../src/db";
import { createFakeGitHub, fakeMergeReadiness, type GitHubClient } from "../src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator } from "../src/loop";
import {
  emptyReview,
  githubClient,
  isMergeReadiness,
  repoLayout,
  stateOfPg,
  writeOk,
} from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
type GitHubRequest = Parameters<GitHubClient["request"]>[0];

type OpenPull = { number: number; title: string; body: string; head: string };

test("a new item given the key of an older open pull request stops and leaves that pull request alone", async () => {
  // An older install already opened #7 from the branch name the new item gets: the key came back.
  const run = await delegate({ older: true });
  try {
    await run.until(async () => (await stateOfPg(run.db, "ENG-11")) === "failed");
    expect(run.pulls).toEqual([
      { number: 7, title: "Older work", body: "The older item's body", head: run.olderHead! },
    ]);
    expect(await tip(run.bare, run.branch!)).toBe(run.olderHead!);
    expect(run.writes(), await run.detail()).toEqual([]);
    const [item] = await listWorkItems(run.db);
    const failed = (await listWorkItemEventRows(run.db, item!.id)).filter(
      (row) => row.toState === "failed",
    );
    expect(failed.map((row) => row.reason)).toEqual(["foreign_pull"]);
    const reason = `Branch ${run.branch} already has open pull request #7 (https://github.com/pmdroid/paws-demo/pull/7), which belongs to other work. Paws did not push to the branch or change the pull request.`;
    expect(run.progress("error").join("\n"), await run.detail()).toContain(reason);
  } finally {
    await run.cleanup();
  }
}, 150_000);

test("an item adopts its own pull request again when the merge job runs again", async () => {
  const run = await delegate({ ciPending: true });
  try {
    await run.until(
      async () => run.pulls.length === 1 && (await stateOfPg(run.db, "ENG-11")) === "merge_queue",
    );
    expect(run.writes()).toEqual(["POST /pulls"]);
    // The merge job runs again while CI is pending and publishes to the pull request it stored.
    await wakeMerge(run.db);
    await run.until(async () => run.writes().includes("PATCH /pulls/1"));
    const writes = run.writes();
    expect(writes.filter((write) => write === "POST /pulls").length).toBeGreaterThanOrEqual(2);
    expect(new Set(writes.filter((write) => write.startsWith("PATCH")))).toEqual(
      new Set(["PATCH /pulls/1"]),
    );
    run.ciReady = true;
    await wakeMerge(run.db);
    await run.until(async () => (await stateOfPg(run.db, "ENG-11")) === "merged");
    expect(run.pulls.map((pull) => pull.number)).toEqual([1]);
    const [item] = await listWorkItems(run.db);
    const failed = (await listWorkItemEventRows(run.db, item!.id)).filter(
      (row) => row.toState === "failed",
    );
    expect(failed).toEqual([]);
  } finally {
    await run.cleanup();
  }
}, 150_000);

function wakeMerge(db: Db): Promise<void> {
  return db.run((q) =>
    q.exec(
      q.orm
        .update(q.t.job)
        .set({ runAt: 0 })
        .where(and(eq(q.t.job.queue, JOB_KIND.merge), eq(q.t.job.status, "pending"))),
    ),
  );
}

async function olderBranch(bare: string, branch: string): Promise<string> {
  const git = (...args: string[]) =>
    exec("git", ["--git-dir", bare, ...args]).then(({ stdout }) => stdout.trim());
  const env = {
    GIT_AUTHOR_NAME: "Older Install",
    GIT_AUTHOR_EMAIL: "older@example.com",
    GIT_COMMITTER_NAME: "Older Install",
    GIT_COMMITTER_EMAIL: "older@example.com",
  };
  const tree = await git("rev-parse", "main^{tree}");
  const main = await git("rev-parse", "main");
  const { stdout } = await exec(
    "git",
    ["--git-dir", bare, "commit-tree", tree, "-p", main, "-m", "Older work"],
    { env: { ...process.env, ...env } },
  );
  const sha = stdout.trim();
  await git("update-ref", `refs/heads/${branch}`, sha);
  return sha;
}

const tip = (bare: string, branch: string) =>
  exec("git", ["--git-dir", bare, "rev-parse", `refs/heads/${branch}`]).then(({ stdout }) =>
    stdout.trim(),
  );

async function delegate(options: { older?: boolean; ciPending?: boolean }) {
  const layout = await repoLayout("paws-key-reuse-");
  const pulls: OpenPull[] = [];
  let branch: string | null = null;
  let olderHead: string | null = null;
  const tracker = createFakeTracker([
    {
      linearIssueId: "reused",
      identifier: "ENG-11",
      title: "Write ok.txt",
      description: null,
      subIssues: [],
    },
  ]);
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock, { backoffBaseMs: 10 });
  const outbox = new OutboxDispatcher(db, systemClock);
  const github = createFakeGitHub();
  const base = githubClient(layout.bare, github);
  const requests: GitHubRequest[] = [];
  let ciReady = options.ciPending !== true;
  const pullJson = (pull: OpenPull) => ({
    number: pull.number,
    state: "open",
    title: pull.title,
    body: pull.body,
    html_url: `https://github.com/pmdroid/paws-demo/pull/${pull.number}`,
    head: { ref: branch, sha: pull.head, repo: { full_name: "pmdroid/paws-demo" } },
    base: { ref: "main", repo: { full_name: "pmdroid/paws-demo" } },
  });
  const client: GitHubClient = {
    async request(req) {
      requests.push(req);
      const read = /\/git\/ref\/heads\/(paws\/.+)$/.exec(req.path)?.[1];
      if (read && branch === null) {
        // The item's branch name is known once Paws first reads it. With `older`, that branch
        // already holds an older item's commit and open pull request #7.
        branch = read;
        if (options.older) {
          olderHead = await olderBranch(layout.bare, branch);
          pulls.push({
            number: 7,
            title: "Older work",
            body: "The older item's body",
            head: olderHead,
          });
        }
      }
      const listing = /\/pulls\?/.test(req.path) && req.method === "GET";
      if (listing && req.path.includes("state=open"))
        return {
          status: 200,
          body:
            branch !== null && req.path.includes(encodeURIComponent(`pmdroid:${branch}`))
              ? pulls.map(pullJson)
              : [],
        };
      if (listing) return { status: 200, body: [] };
      if (req.method === "POST" && req.path.endsWith("/pulls")) {
        if (pulls.length > 0)
          return { status: 422, body: { message: "A pull request already exists" } };
        const created = await base.request(req);
        const body = req.body as { title: string; body: string };
        pulls.push({
          number: 1,
          title: body.title,
          body: body.body,
          head: await tip(layout.bare, branch!),
        });
        return created;
      }
      const patching = /\/pulls\/(\d+)$/.exec(req.path);
      if (req.method === "PATCH" && patching) {
        const pull = pulls.find((entry) => entry.number === Number(patching[1]));
        if (!pull) return { status: 404, body: { message: "Not Found" } };
        const body = req.body as { title?: string; body: string };
        if (body.title !== undefined) pull.title = body.title;
        pull.body = body.body;
        return { status: 200, body: pullJson(pull) };
      }
      if (!ciReady && isMergeReadiness(req)) {
        const body = fakeMergeReadiness(
          (req.body as { variables: { head: string } }).variables.head,
        );
        body.data.repository.object.statusCheckRollup.contexts.nodes = [
          { name: "ci", conclusion: null },
        ];
        return { status: 200, body };
      }
      return base.request(req);
    },
  };
  let sequence = 0;
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    pawsRoot: layout.pawsRoot,
    home: layout.home,
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: layout.bare }],
    retryBaseMs: 10,
    ciReadDebounceMs: 0,
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client,
    }),
    launch(input) {
      sequence += 1;
      const scriptPath = path.join(layout.root, `reuse-${sequence}.json`);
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
  const detail = async () =>
    JSON.stringify({
      state: await stateOfPg(db, "ENG-11"),
      jobs: (await listJobs(db)).map(
        (job) => `${job.queue}:${job.status}:${job.attempts}:${job.lastError ?? ""}`,
      ),
      progress: tracker.progress.map((update) => `${update.kind}: ${update.body}`),
      requests: requests
        .map((req) => `${req.method} ${req.path}`)
        .filter((line) => !line.includes("/access_tokens")),
    });
  return {
    db,
    bare: layout.bare,
    pulls,
    get branch() {
      return branch;
    },
    get olderHead() {
      return olderHead;
    },
    set ciReady(ready: boolean) {
      ciReady = ready;
    },
    /** The pull request writes Paws sent: opening and changing pull requests. */
    writes: () =>
      requests
        .filter(
          (req) =>
            (req.method === "POST" && req.path.endsWith("/pulls")) ||
            (req.method === "PATCH" && /\/pulls\/\d+$/.test(req.path)),
        )
        .map(
          (req) =>
            `${req.method} /pulls${req.method === "PATCH" ? `/${req.path.split("/").at(-1)}` : ""}`,
        ),
    progress: (kind: string) =>
      tracker.progress.filter((update) => update.kind === kind).map((update) => update.body),
    detail,
    async until(done: () => Promise<boolean>) {
      await waitFor(
        async () => {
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

function linearEvent(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:reused",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "reused",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}
