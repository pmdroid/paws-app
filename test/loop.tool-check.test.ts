import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { runAgent } from "../src/acp";
import { JOB_KIND, systemClock } from "../src/core";
import {
  EXECUTION_QUEUE,
  getItemCandidate,
  getWorkItem,
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  type Execution,
} from "../src/db";
import { registerExecutions, type RunnerAsk } from "../src/executions";
import type { AgentLaunch } from "../src/loop";
import type { StageTool } from "../src/plugins";
import { cloneRunnerPg, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { forGitHub } from "./github-repository";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { stage } from "./stage-fixture";
import { attachTestWork } from "./start-work";
import { waitFor } from "./wait-for";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const file = { url: "https://example.com/scan", sha256: "a".repeat(64) };
const scanner: StageTool = {
  ...{ name: "scan", version: "1.0.0", downloads: { x64: file, arm64: file } },
};
const scan = stage(["runTool"], async (_, context) => {
  for (const on of ["base", "head"] as const) {
    const { stdout } = await context.runTool({ tool: "scan", on, args: ["--json"] });
    if (stdout !== "[]") return { kind: "blocked", reason: "Something was found." };
  }
  return { kind: "pass", evidence: [] };
});

async function origin(root: string): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  const policy = `specVersion: "0.1"
items:
  - id: security
    kind: verify-widgets
    gate: beforePR
    config: {}
`;
  await writeFile(path.join(seed, ".agents", "closeout.yaml"), policy);
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  return bare;
}

test("Closeout sends the commands of a security scan as executions of the item's commit", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-tool-check-"));
  const bare = await origin(root);
  const [pawsRoot, home] = [path.join(root, "paws"), path.join(root, "home")];
  for (const folder of [pawsRoot, home]) await mkdir(folder, { recursive: true });
  const { db, close } = await tempStore();
  const jobs = new JobLoop(db, systemClock);
  const outbox = new OutboxDispatcher(db, systemClock);
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const closing = new AbortController();
  const asked: Execution[] = [];
  const at = { runId: "run", generation: 1, commandId: "command" };
  await registerExecutions(
    db,
    jobs,
    systemClock,
    {
      runner: {
        async run(execution) {
          asked.push(execution);
          return { result: at };
        },
      },
    },
    closing.signal,
  );
  const output = new Blob(["[]"]);
  const launch: AgentLaunch = (input) => {
    const script = path.join(root, `script-${crypto.randomUUID()}.json`);
    const write = {
      ...{ type: "fs_write", content: "new\n" },
      path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
    };
    const end = { type: "end", stopReason: "end_turn" };
    writeFileSync(script, JSON.stringify({ steps: [write, end] }));
    return { command: process.execPath, args: [fakeAgent, "", script], env: process.env };
  };
  const github = createFakeGitHub();
  const orchestrator = attachTestWork({
    ...{ store: db, jobs, outbox, clock: systemClock, pawsRoot, home, launch },
    issues: [{ id: "issue", identifier: "ENG-7", title: "Settings screen", description: null }],
    admission: workspaceAdmission(db),
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      ...{ appId: "1", installationId: "2", privateKeyPem: privateKey as string },
      client: githubClient(bare, github),
    })),
    verifyStages: [{ plugin: { ...scan, definition: { ...scan.definition, tools: [scanner] } } }],
    remoteExecution: {
      agentForItem: () => cloneRunnerPg(repository, runAgent, db),
      agentForSession: () => runAgent,
      async readCommand(result) {
        expect(result).toEqual(at);
        return {
          ...{ executionId: "e", commandId: at.commandId, role: "implementer" },
          ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
          ...{ agentExited: true, checkRunnerId: "vm", checkToolOutput: output },
          toolReport: {
            ...{ name: "scan", exitCode: 0, durationMs: 1, stderrTail: "" },
            output: {
              ...{ id: "o", path: "scan.out", displayName: "scan.out", attachToIssue: false },
              ...{ mimeType: "application/octet-stream", sizeBytes: output.size },
              sha256: createHash("sha256").update("[]").digest("hex"),
            },
          },
        };
      },
    },
  });
  try {
    await orchestrator.startIssue();
    let turning = true;
    const turn = jobs.tick([JOB_KIND.start]).finally(() => {
      turning = false;
    });
    await waitFor(
      async () => {
        await jobs.tick([EXECUTION_QUEUE]);
        return !turning;
      },
      { timeoutMs: 60_000, what: "the turn and its Closeout to end" },
    );
    await turn;
    const item = (await listWorkItems(db))[0]!;
    expect((await getWorkItem(db, item.id))?.state).toBe("merge_queue");
    const head = (await getItemCandidate(db, item.id))!.sha;
    expect(asked.map(({ key }) => key.split(":").at(-1))).toEqual(["0", "1"]);
    expect(asked.map(({ key }) => key.startsWith(`check:${item.id}:security:`))).toEqual([
      true,
      true,
    ]);
    expect(asked.map(({ input }) => (input as RunnerAsk).command)).toMatchObject(
      ["base", "head"].map((on) => ({
        repository: { baseSha: head },
        tool: { name: "scan", args: ["--json"], stage: { on } },
      })),
    );
  } finally {
    closing.abort();
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
