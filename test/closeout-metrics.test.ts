import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import {
  createCloseoutSession,
  workspacePolicyFiles,
  type CloseoutSessionEvent,
} from "../src/closeout-spec";
import { FakeClock, systemClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  closeoutTestTimingsSteps,
  getCloseoutProgress,
  listWorkItems,
  releaseTestPermit,
  takeTestPermit,
} from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { type AgentLaunch } from "../src/loop";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { defaultRecorder } from "../src/metrics";
import { cloneRunnerPg, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { tempStore } from "./pglite";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

async function originRepo(root: string, testLane: boolean, rulecheck: boolean): Promise<string> {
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
${
  testLane
    ? `  - id: test
    kind: command
    gate: beforePR
    exec: ["bun", "test"]
    timeoutSeconds: 10
    select: { runner: bun }
  - id: test-extra
    kind: command
    gate: beforePR
    exec: ["bun", "test", "--timeout=5000"]
    timeoutSeconds: 10
    select: { runner: bun }
`
    : ""
}
`,
  );
  if (rulecheck) {
    const rules = path.join(seed, ".rulecheck", "rules");
    await mkdir(rules, { recursive: true });
    await writeFile(path.join(rules, "fixture.txt"), "Schedule Rulecheck");
  }
  if (testLane)
    await writeFile(
      path.join(seed, "check.test.ts"),
      'import { test } from "bun:test"; test("pass", () => {});\n',
    );
  await writeFile(path.join(seed, "README.md"), "seed\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "seed"]);
  await exec("git", ["-C", seed, "remote", "add", "origin", bare]);
  await exec("git", ["-C", seed, "push", "-u", "origin", "main"]);
  return bare;
}

async function runScenario(
  commandFailure?: "lost" | "empty",
  lane?: {
    waits: readonly number[];
    finishWhileWaiting?: boolean;
    rulecheck?: boolean;
    expected: number | null;
  },
) {
  const checks: boolean[] = [];
  const root = await mkdtemp(path.join(tmpdir(), "paws-closeout-metrics-"));
  const bare = await originRepo(root, lane !== undefined, lane?.rulecheck ?? false);
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  const fakeClock = new FakeClock(Date.now());
  const clock = lane ? fakeClock : systemClock;
  const runnerId = "test-runner";
  const holder = "other-check";
  let waited = 0;
  let finish: (() => unknown) | undefined;
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-11",
      title: "Metrics check",
      description: null,
      subIssues: [],
    },
  ]);
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const runner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (lane && options.checkpoint !== false) {
        if (!options.prepareOnly) {
          await writeFile(path.join(options.worktreePath, "feature.txt"), "ok\n");
          await exec("git", ["-C", options.worktreePath, "add", "feature.txt"]);
          await exec("git", [
            "-C",
            options.worktreePath,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-m",
            "Add feature",
          ]);
        }
        return {
          role: options.role,
          identity: { session: "test-session", provider: "fixture", model: "fixture-model" },
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
        };
      }
      if (options.checkpoint !== false) return runAgent(options);
      checks.push(Boolean(options.checksCommand));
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
      if (lane) {
        const head = (
          await exec("git", ["-C", options.worktreePath, "rev-parse", "HEAD"])
        ).stdout.trim();
        const [item] = await listWorkItems(db);
        const progress = await getCloseoutProgress(db, item!.id, head);
        if (lane.rulecheck) expect(progress).toBeNull();
        else expect(progress?.steps.find(({ id }) => id === "lint")?.state).toBe("running");
        finish = () =>
          options.closeoutProgress!.record({
            type: "finished",
            id: "test",
            kind: "command",
            head,
            command: "bun test",
            attempt: 1,
            maxAttempts: null,
            state: "passed",
            durationMs: 100,
            exitCode: 0,
            timedOut: false,
            stdout: "",
            stderr: "",
            truncated: false,
          });
        for (const [index] of (lane.waits.length > 0 ? lane.waits : [0]).entries()) {
          if (lane.waits.length > 0)
            expect(await takeTestPermit(db, { runId: holder, runnerId, now: clock.now() })).toEqual(
              {
                granted: true,
              },
            );
          const runId = `checks-${index}`;
          await options.testLane!({ runId, runnerId, runner: runnerId, hold: async () => {} });
          await releaseTestPermit(db, runId, clock.now(), true);
        }
      }
      const progressEvents: CloseoutSessionEvent[] = [];
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        onProgress: (event) => {
          if (lane && event.type !== "report" && event.id === "test") progressEvents.push(event);
        },
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of listed.pending) await session.run(id);
      for (const event of progressEvents) await options.closeoutProgress!.record(event);
      const report = await session.report({ probes: true });
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: lane?.rulecheck
          ? JSON.stringify({
              ...JSON.parse(report),
              rulecheck: { outcome: "clean", findings: [], version: "fixture", stderrTail: "" },
            })
          : report,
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
  const orchestrator = attachOrchestrator({
    store: db,
    admission: workspaceAdmission(db),
    jobs,
    outbox,
    clock,
    pawsRoot,
    home,
    tracker,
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
    ...(lane && {
      testLaneWait: {
        pollMs: 1,
        askAfterMs: 30 * 60_000,
        sleep: async () => {
          fakeClock.advance(lane.waits[waited++]!);
          if (lane.finishWhileWaiting) {
            await finish!();
            fakeClock.advance(10_000);
          }
          await releaseTestPermit(db, holder, clock.now(), true);
        },
      },
    }),
  });
  defaultRecorder.drain(Number.POSITIVE_INFINITY);
  try {
    await orchestrator.onLinearEvent({
      dedupeKey: "ev-1",
      action: "created",
      sessionId: "ses_1",
      issueId: "issue",
      payload: "{}",
    } as AcceptedLinearEvent);
    await jobs.tick();
    const items = await listWorkItems(db);
    expect(items.length).toBe(1);
    expect(checks).toEqual([true]);
    expect(Boolean(items[0]?.acceptedHead)).toBe(commandFailure === undefined);
    if (lane) {
      expect(waited).toBe(lane.waits.length);
      const progress = await getCloseoutProgress(db, items[0]!.id, items[0]!.acceptedHead!);
      const step = progress?.steps.find(({ id }) => id === "test");
      expect(step?.state).toBe("passed");
      expect(step?.laneWaitMs).toBe(lane.expected);
      expect(step?.durationMs).toBeNull();
      const timings = await db.run((q) =>
        closeoutTestTimingsSteps(q, { from: 0, split: 0, to: Number.MAX_SAFE_INTEGER }),
      );
      expect(timings).toEqual([
        {
          current: true,
          count: 1,
          medianFiles: 1,
          medianSecondsPerFile: (step!.finishedAt! - step!.startedAt!) / 1000,
        },
      ]);
      expect(progress?.steps.find(({ id }) => id === "lint")?.laneWaitMs).toBeNull();
      expect(progress?.steps.find(({ id }) => id === "test-extra")?.laneWaitMs).toBe(
        lane.finishWhileWaiting ? lane.expected! + 10_000 : lane.expected,
      );
    }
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

test.each([
  { waits: [240_000], expected: 240_000 },
  { waits: [60_000, 90_000], expected: 150_000, rulecheck: true },
  { waits: [120_000], finishWhileWaiting: true, expected: 120_000 },
  { waits: [], expected: null },
])(
  "Closeout records test lane waits of $waits as $expected ms",
  async (lane) => {
    await runScenario(undefined, lane);
  },
  60_000,
);
