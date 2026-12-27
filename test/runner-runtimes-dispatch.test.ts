import { execFile } from "node:child_process";
import { writeFixturePolicy } from "./helpers";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import type { Clock } from "../src/core";
import { JobLoop, OutboxDispatcher } from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import type { RuntimeList } from "../src/runtimes";
import { githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { cloneRunner } from "./helpers";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test("a runner-backed run gets mise.toml's runtimes from the mirror while origin cannot be fetched", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-runtimes-dispatch-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await writeFile(path.join(seed, "mise.toml"), '[tools]\nbun = "1.4.2"\n');
  writeFixturePolicy(seed);
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  const pawsRoot = path.join(root, "paws");
  await mkdir(pawsRoot, { recursive: true });
  const { db, close } = await tempStore();
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ACME-7",
      title: "Widgets",
      description: null,
      subIssues: [],
    },
  ]);
  const repository = { owner: "acme", repo: "widgets" };
  const lists: Array<RuntimeList | undefined> = [];
  const journal: string[] = [];
  const runner = cloneRunner(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      await rename(bare, `${bare}.away`);
      try {
        lists.push(await options.runtimes?.());
      } finally {
        await rename(`${bare}.away`, bare);
      }
      throw new Error("the fake runner stops after the dispatch");
    },
  );
  const github = createFakeGitHub();
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    tracker,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    })),
    launch: () => ({ command: "false", args: [], env: process.env }),
    journal: (line) => journal.push(line),
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runAgent },
  });
  try {
    await orchestrator.onLinearEvent(created());
    await db.run((q) => q.exec(q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" })));
    await jobs.tick();
    expect(lists).toEqual([{ runtimes: [{ tool: "bun", version: "1.4.2" }], notices: [] }]);
    expect(journal.filter((line) => line.startsWith("runtimes "))).toEqual([]);
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

function created(): AcceptedLinearEvent {
  return {
    dedupeKey: "created:issue",
    deliveryId: null,
    source: "webhook",
    action: "created",
    sessionId: "ses_1",
    issueId: "issue",
    activityId: null,
    actorId: null,
    body: null,
    signal: null,
    updatedAtMs: Date.now(),
    payload: "{}",
  };
}
