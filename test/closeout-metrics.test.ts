import { attachTestWork, type TestIssue } from "./start-work";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import { systemClock } from "../src/core";
import { JobLoop, OutboxDispatcher, listWorkItems } from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { type AgentLaunch } from "../src/loop";
import { defaultRecorder } from "../src/metrics";
import { cloneRunnerPg, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";
import { checksOf } from "./closeout-runner";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

async function originRepo(root: string): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await mkdir(seed, { recursive: true });
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["init", "-b", "main", seed]);
  await exec("git", ["-C", seed, "config", "user.name", "Seed"]);
  await exec("git", ["-C", seed, "config", "user.email", "seed@example.com"]);
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    `specVersion: "0.1"
items:
  - id: lint
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 10
`,
  );
  await writeFile(path.join(seed, "README.md"), "seed\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "seed"]);
  await exec("git", ["-C", seed, "remote", "add", "origin", bare]);
  await exec("git", ["-C", seed, "push", "-u", "origin", "main"]);
  return bare;
}

async function runScenario(commandFailure?: "lost" | "empty") {
  const checks: boolean[] = [];
  const root = await mkdtemp(path.join(tmpdir(), "paws-closeout-metrics-"));
  const bare = await originRepo(root);
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  const clock = systemClock;
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const issues: TestIssue[] = [
    {
      id: "issue",
      identifier: "ENG-11",
      title: "Metrics check",
      description: null,
    },
  ];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const runner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) return runAgent(options);
      checks.push(Boolean(checksOf(options)));
      if (commandFailure === "lost") throw new Error("Runner work is fenced.");
      if (commandFailure === "empty")
        return {
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
        };
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of listed.pending) await session.run(id);
      const report = await session.report({ probes: true });
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: report,
      };
    },
    db,
  );
  const launch: AgentLaunch = (input) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
            content: "ok\n",
          },
          { type: "end", stopReason: "end_turn" },
        ],
      }),
    );
    return { command: process.execPath, args: [fakeAgent, "", scriptPath], env: process.env };
  };
  const github = createFakeGitHub();
  const orchestrator = attachTestWork({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    issues,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    })),
    launch,
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runAgent },
  });
  defaultRecorder.drain(Number.POSITIVE_INFINITY);
  try {
    await orchestrator.startIssue();
    await jobs.tick();
    const items = await listWorkItems(db);
    expect(items.length).toBe(1);
    expect(checks).toEqual([true]);
    expect(Boolean(items[0]?.acceptedHead)).toBe(commandFailure === undefined);
    if (commandFailure) expect(items[0]?.state).toBe("awaiting_input");
    return defaultRecorder.drain(Number.POSITIVE_INFINITY);
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}

test("Closeout records agent turns per verification and checks runs without results", async () => {
  const passedRows = await runScenario();
  expect(passedRows.find((row) => row.name === "closeout.agent_turns")?.sum).toBe(0);
  expect(passedRows.find((row) => row.name === "closeout.checks_without_results")).toBeUndefined();

  for (const failure of ["lost", "empty"] as const) {
    const rows = await runScenario(failure);
    expect(rows.find((row) => row.name === "closeout.agent_turns")?.sum).toBe(0);
    expect(rows.find((row) => row.name === "closeout.checks_without_results")?.count).toBe(1);
  }
}, 60_000);
