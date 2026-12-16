import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutSession, workspacePolicyFiles } from "../src/closeout-spec";
import type { Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getRun,
  listCloseoutProgress,
  listWorkItems,
  putWorkspaceUser,
  recordAgentCloseout,
  syncWorkspaceMember,
  type AgentCloseoutProgress,
  type Db,
} from "../src/db";
import { createFakeGitHub } from "../src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { attachOrchestrator, type AgentLaunch } from "../src/loop";
import { cloneRunnerPg, githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { runnerCheckout } from "./helpers";
import { seed as seedRows } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const THIRTEEN = Array.from({ length: 13 }, (_, index) => `check-${index + 1}`);

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

test("the runner checks command carries the checks passed in the turn at this head and runs only the rest", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paws-turn-carried-"));
  const marks = path.join(root, "ran");
  const bare = await origin(root, marks);
  const pawsRoot = path.join(root, "paws");
  const home = path.join(root, "home");
  await mkdir(pawsRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  const { db, close } = await tempStore();
  const clock: Clock = { now: () => Date.now(), mono: () => performance.now() };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ENG-7",
      title: "Settings screen",
      description: null,
      subIssues: [],
    },
  ]);
  const ran = () => {
    const lines = existsSync(marks) ? readFileSync(marks, "utf8").trim().split("\n") : [];
    rmSync(marks, { force: true });
    return lines.filter(Boolean);
  };
  const checksCommands: Array<readonly string[]> = [];
  const checksRan: string[][] = [];
  const repository = { owner: "pmdroid", repo: "paws-demo" };
  const inner = cloneRunnerPg(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) return runAgent(options);
      checksCommands.push(options.carried ?? []);
      ran();
      const session = createCloseoutSession(options.worktreePath, {
        policy: async () => workspacePolicyFiles(options.worktreePath),
        ...(options.carried ? { carried: options.carried } : {}),
      });
      const listed = JSON.parse(await session.report()) as { pending: string[] };
      for (const id of listed.pending) await session.run(id);
      checksRan.push(ran());
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: await session.report({ probes: true }),
      };
    },
    db,
  );
  let turnRecorded = false;
  const runner = async (options: RunAgentOptions): Promise<RunAgentResult> => {
    const result = await inner(options);
    if (options.checkpoint === false || options.role !== "implementer" || turnRecorded)
      return result;
    turnRecorded = true;
    const events: AgentCloseoutProgress[] = [];
    const tree = runnerCheckout(options.pawsRoot, options.itemId);
    const session = createCloseoutSession(tree, {
      policy: async () => workspacePolicyFiles(tree),
      onProgress: (event) => {
        if (event.type === "started" || event.type === "finished") events.push(event);
      },
    });
    await session.report();
    for (const id of THIRTEEN) await session.run(id);
    const itemId = (await getRun(db, options.runId))!.itemId;
    for (const event of events)
      await recordAgentCloseout(
        db,
        options.runId,
        itemId,
        event.type === "finished" && event.id === "check-13" ? { ...event, clean: false } : event,
        Date.now(),
      );
    ran();
    return result;
  };
  const launch: AgentLaunch = (input) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          {
            type: "fs_write",
            path: path.join(runnerCheckout(pawsRoot, input.itemId), "feature.txt"),
            content: "new\n",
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
    githubForRepository: () => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github),
    }),
    launch,
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runAgent },
  });
  try {
    await orchestrator.onLinearEvent(created());
    const turn = jobs.tick();
    await attachRunnerLease(db);
    await turn;

    expect(checksCommands).toHaveLength(1);
    expect([...checksCommands[0]!].sort()).toEqual(THIRTEEN.slice(0, 12).sort());
    expect(checksRan).toEqual([["check-13"]]);
    const item = (await listWorkItems(db))[0]!;
    const steps = (await listCloseoutProgress(db))
      .filter((entry) => entry.itemId === item.id)
      .at(-1)!.steps;
    for (const id of THIRTEEN.slice(0, 12))
      expect(steps.find((step) => step.id === id)).toMatchObject({
        state: "passed",
        detail: expect.stringContaining("passed in the agent's turn"),
      });
    expect(steps.find((step) => step.id === "check-13")?.detail ?? "").not.toContain(
      "passed in the agent's turn",
    );
  } finally {
    await orchestrator.shutdown();
    await close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);

async function origin(root: string, marks: string): Promise<string> {
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  await exec("git", ["-C", seed, "config", "user.email", "paws-test@example.com"]);
  await exec("git", ["-C", seed, "config", "user.name", "Paws Test"]);
  await exec("git", ["-C", seed, "config", "commit.gpgsign", "false"]);
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  const mark = (id: string) =>
    JSON.stringify([
      process.execPath,
      "-e",
      `require("node:fs").appendFileSync(${JSON.stringify(marks)}, "${id}\\n")`,
    ]);
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    [
      'specVersion: "0.1"',
      "items:",
      ...THIRTEEN.flatMap((id) => [
        `  - id: ${id}`,
        "    kind: command",
        "    gate: beforePR",
        `    exec: ${mark(id)}`,
        "    timeoutSeconds: 30",
      ]),
      "",
    ].join("\n"),
  );
  await writeFile(path.join(seed, "README.md"), "paws demo\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  return bare;
}

async function attachRunnerLease(db: Db): Promise<void> {
  const run = (await waitFor(
    async () => {
      const item = (await listWorkItems(db))[0];
      const found = item?.currentRunId ? await getRun(db, item.currentRunId) : null;
      return found?.status === "active" ? found : null;
    },
    { timeoutMs: 20_000, what: "the implement run to become active" },
  ))!;
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: "user-1",
    linearUserId: "user-linear",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await seedRows(db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "ws-1", linearOrganizationId: "org-1", name: "Workspace", createdAt: now }),
  );
  await syncWorkspaceMember(db, {
    workspaceId: "ws-1",
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now,
  });
  await seedRows(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: "runner-1",
        workspaceId: "ws-1",
        ownerUserId: userId,
        name: "Runner",
        status: "active",
        createdAt: now,
        lastSeenAt: now,
      }),
    (q) => q.orm.insert(q.t.runnerCapacity).values({ runnerId: "runner-1", capacity: 1 }),
    (q) =>
      q.orm.insert(q.t.runnerWork).values({
        runId: run.id,
        runnerId: "runner-1",
        workspaceId: "ws-1",
        generation: 1,
        runnerFence: 0,
        commandId: `cmd-${run.id}`,
        leaseUntil: now + 60_000,
      }),
  );
}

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
