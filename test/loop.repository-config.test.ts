import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { JOB_KIND, type Clock } from "../src/core";
import { JobLoop, OutboxDispatcher, listJobs, listWorkItems } from "../src/db";
import { createFakeCloseoutGate } from "../src/closeout";
import { createFakeGitHub } from "../src/github";
import { createFakeTracker } from "../src/linear";
import { attachOrchestrator, type AgentLaunch } from "../src/loop";
import { gitIdentity, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

async function verified(content: string | null) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-repository-config-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await gitIdentity(seed);
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    'specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 30\n',
  );
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue-ENG-1",
      identifier: "ENG-1",
      title: "Task",
      description: null,
      subIssues: [],
    },
  ]);
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, clock);
  let launches = 0;
  const launch: AgentLaunch = ({ worktree }) => {
    const script = path.join(root, `script-${++launches}.json`);
    const write = { type: "fs_write", path: path.join(worktree, ".agents/paws.yaml"), content };
    const steps = content === null || launches > 1 ? [] : [write];
    writeFileSync(
      script,
      JSON.stringify({ steps: [...steps, { type: "end", stopReason: "end_turn" }] }),
    );
    const result = path.join(root, `result-${launches}.json`);
    return { command: process.execPath, args: [fakeAgent, result, script], env: process.env };
  };
  const github = createFakeGitHub();
  const gate = createFakeCloseoutGate();
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox: new OutboxDispatcher(db, clock),
    clock,
    pawsRoot: path.join(root, "paws"),
    home: path.join(root, "home"),
    tracker,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl: bare }],
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    }),
    launch,
    closeoutGate: () => gate,
  });
  const read = async () => ({
    state: (await listWorkItems(db))[0]!.state,
    resumes: (await listJobs(db))
      .filter((job) => job.queue === JOB_KIND.resume)
      .map((job) => job.payload as { reason: string; handoff: string }),
  });
  try {
    await orchestrator.onLinearEvent({
      dedupeKey: "created:ENG-1",
      deliveryId: null,
      source: "webhook",
      action: "created",
      sessionId: "ses_ENG-1",
      issueId: "issue-ENG-1",
      activityId: null,
      actorId: null,
      body: null,
      signal: null,
      updatedAtMs: Date.now(),
      payload: "{}",
    });
    let seen = await read();
    while (seen.state !== "merge_queue" && seen.resumes.length === 0) {
      if ((await jobs.tick()) === null) break;
      seen = await read();
    }
    return seen;
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}

test("Closeout doesn't accept a head that adds an unknown key to .agents/paws.yaml", async () => {
  const { state, resumes } = await verified("version: 1\nagents:\n  presets:\n    small: {}\n");
  expect(state).toBe("queued");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]!.reason).toBe("findings");
  expect(resumes[0]!.handoff).toContain("Paws can't parse `.agents/paws.yaml` at");
  expect(resumes[0]!.handoff).toContain(
    '`.agents/paws.yaml` is invalid: /agents has unknown key "presets"',
  );
}, 90_000);

test.each([
  ["whose .agents/paws.yaml parses", "version: 1\n"],
  ["that doesn't touch .agents/paws.yaml", null],
])(
  "Closeout accepts a head %s as before",
  async (_, content) => {
    const { state, resumes } = await verified(content);
    expect(state).toBe("merge_queue");
    expect(resumes).toEqual([]);
  },
  90_000,
);
