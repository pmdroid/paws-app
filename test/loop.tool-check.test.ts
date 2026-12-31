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
  EXECUTION_ENDED_QUEUE,
  EXECUTION_QUEUE,
  executionSteps,
  getItemCandidate,
  getWorkItem,
  halt,
  hasOpenItemJobSteps,
  JobLoop,
  listWorkItems,
  OutboxDispatcher,
  wakeWaitingJobSteps,
  type Execution,
} from "../src/db";
import { registerExecutions, type ExecutionKinds, type RunnerAsk } from "../src/executions";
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

type Kind = ExecutionKinds[string];

/* Why: Planes share the database and the git mirror, and nothing in memory. */
async function fixture(kind?: (asked: Execution[]) => Kind, found: () => string = () => "[]") {
  const root = await mkdtemp(path.join(tmpdir(), "paws-tool-check-"));
  const bare = await origin(root);
  const { db, close } = await tempStore();
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const asked: Execution[] = [];
  const at = { runId: "run", generation: 1, commandId: "command" };
  const github = createFakeGitHub();
  const planes: { closing: AbortController; stop(): Promise<void> }[] = [];
  const runner = kind?.(asked) ?? {
    async run(execution) {
      asked.push(execution);
      return { result: at };
    },
  };

  async function plane() {
    const [pawsRoot, home] = [path.join(root, "paws"), path.join(root, "home")];
    for (const each of [pawsRoot, home]) await mkdir(each, { recursive: true });
    const jobs = new JobLoop(db, systemClock);
    const outbox = new OutboxDispatcher(db, systemClock);
    const closing = new AbortController();
    const ended = async (execution: Execution) => {
      await db.transaction((q) => wakeWaitingJobSteps(q, execution.id, systemClock.now()));
    };
    const kinds = { runner: { ...runner, ended } };
    await registerExecutions(db, jobs, systemClock, kinds, closing.signal);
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
          const said = found();
          const output = new Blob([said]);
          return {
            ...{ executionId: "e", commandId: at.commandId, role: "implementer" },
            ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
            ...{ agentExited: true, checkRunnerId: "vm", checkToolOutput: output },
            toolReport: {
              ...{ name: "scan", exitCode: 0, durationMs: 1, stderrTail: "" },
              output: {
                ...{ id: "o", path: "scan.out", displayName: "scan.out", attachToIssue: false },
                ...{ mimeType: "application/octet-stream", sizeBytes: output.size },
                sha256: createHash("sha256").update(said).digest("hex"),
              },
            },
          };
        },
      },
    });
    const made = {
      ...{ jobs, orchestrator, closing },
      async stop() {
        closing.abort();
        await orchestrator.shutdown();
        planes.splice(planes.indexOf(made), 1);
      },
    };
    planes.push(made);
    return made;
  }

  const item = async () => (await getWorkItem(db, (await listWorkItems(db))[0]!.id))!;
  return {
    ...{ db, asked, at, plane, item },
    state: async () => (await item()).state,
    async close() {
      for (const each of [...planes]) await each.stop();
      await close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

type Plane = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["plane"]>>;
const commands = ({ jobs }: Plane) => jobs.tick([EXECUTION_QUEUE, EXECUTION_ENDED_QUEUE]);
const closeout = ({ jobs }: Plane) => jobs.tick([JOB_KIND.reverify]);
const waiting = { timeoutMs: 60_000, what: "Closeout to end" };

async function begin(plane: Plane) {
  await plane.orchestrator.startIssue();
  await plane.jobs.tick([JOB_KIND.start]);
}

test("Closeout sends the commands of a security scan as executions of the item's commit", async () => {
  const f = await fixture();
  try {
    const one = await f.plane();
    await begin(one);
    expect(await f.state()).toBe("verifying");
    await waitFor(async () => {
      await commands(one);
      await closeout(one);
      return (await f.state()) !== "verifying";
    }, waiting);
    const item = await f.item();
    expect(item.state).toBe("merge_queue");
    const head = (await getItemCandidate(f.db, item.id))!.sha;
    expect(f.asked.map(({ key }) => key.split(":").at(-1))).toEqual(["0", "1"]);
    expect(f.asked.map(({ key }) => key.startsWith(`check:${item.id}:security:`))).toEqual([
      true,
      true,
    ]);
    expect(f.asked.map(({ input }) => (input as RunnerAsk).command)).toMatchObject(
      ["base", "head"].map((on) => ({
        repository: { baseSha: head },
        tool: { name: "scan", args: ["--json"], stage: { on } },
      })),
    );
  } finally {
    await f.close();
  }
}, 90_000);

test("another control plane goes on after each step, and no check runs twice", async () => {
  const f = await fixture();
  try {
    let plane = await f.plane();
    await begin(plane);
    await waitFor(async () => {
      for (const step of [commands, closeout]) {
        await plane.stop();
        plane = await f.plane();
        await step(plane);
      }
      return (await f.state()) !== "verifying";
    }, waiting);
    expect(await f.state()).toBe("merge_queue");
    expect(f.asked).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 90_000);

test("two control planes work on one Closeout and ask for each check once", async () => {
  const f = await fixture();
  try {
    const planes = [await f.plane(), await f.plane()];
    await begin(planes[0]!);
    await waitFor(async () => {
      await Promise.all(planes.flatMap((plane) => [commands(plane), closeout(plane)]));
      return (await f.state()) !== "verifying";
    }, waiting);
    expect(await f.state()).toBe("merge_queue");
    expect(f.asked).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 90_000);

test("a Stop ends the command and the Closeout that waits for it", async () => {
  const f = await fixture((asked) => ({
    async run(execution, _signal, send) {
      asked.push(execution);
      const until = systemClock.now() + 60_000;
      await f.db.transaction((q) => send(q, { dispatchId: "d", until }));
      return "away";
    },
  }));
  try {
    const plane = await f.plane();
    await begin(plane);
    await waitFor(async () => {
      await commands(plane);
      return f.asked.length === 1;
    });
    const item = await f.item();
    await halt(f.db, item, systemClock.now());
    const [{ id }] = f.asked as [Execution];
    expect(await f.db.run((q) => executionSteps(q, id))).toMatchObject({ state: "cancelled" });
    await commands(plane);
    await closeout(plane);
    expect(f.asked).toHaveLength(1);
    expect(await f.db.run((q) => hasOpenItemJobSteps(q, JOB_KIND.reverify, item.id))).toBe(false);
  } finally {
    await f.close();
  }
}, 90_000);

test("a red check that a person sends again asks the runner anew, and nothing else does", async () => {
  let found = '["secret"]';
  const f = await fixture(undefined, () => found);
  try {
    const plane = await f.plane();
    const settle = () =>
      waitFor(async () => {
        await commands(plane);
        await closeout(plane);
        return (await f.state()) !== "verifying";
      }, waiting);
    await begin(plane);
    await settle();
    expect(await f.state()).toBe("awaiting_input");
    const before = f.asked.length;
    expect(await commands(plane)).toBeNull();
    expect(f.asked).toHaveLength(before);
    found = "[]";
    expect(await plane.orchestrator.answerQuestion("Retry Closeout")).toBe("answered");
    await settle();
    expect(await f.state()).toBe("merge_queue");
    expect(f.asked).toHaveLength(before + 2);
  } finally {
    await f.close();
  }
}, 90_000);
