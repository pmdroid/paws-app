import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "bun:test";
import { runAgent, type RunAgentOptions, type RunAgentResult } from "../src/acp";
import { createCloseoutGate } from "../src/closeout";
import type { Clock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  getRun,
  getRunProfileSteps,
  getWorkItem,
  listWorkItems,
  listWorkItemEventRows,
  postgresDb,
  putWorkspaceUser,
  saveRunProfileSteps,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import { createFakeGitHub } from "../packages/plugin-github/src/github";
import { createFakeTracker, type AcceptedLinearEvent } from "../src/linear";
import { type AgentLaunch } from "../src/loop";
import { attachPlain as attachOrchestrator } from "./scripted-intake";
import { findOpenQuestion } from "../src/questions";
import { githubClient } from "./e2e-harness";
import { workspaceAdmission } from "./fake-workspace";
import { seed as seedRows } from "./pglite-fixtures";
import { cloneRunner, runnerCheckout } from "./helpers";
import { pgliteDb } from "./pglite";
import { waitFor } from "./wait-for";
import { forGitHub } from "./github-repository";

const exec = promisify(execFile);
const fakeAgent = new URL("../src/acp/testing/fake-agent.ts", import.meta.url).pathname;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const repository = { owner: "acme", repo: "app" };
const EMPTY = JSON.stringify({ required: [], pending: [], blocked: null, bypassed: false });

const ROUTE = {
  name: "feature",
  preset: "small",
  paths: ["feature.txt"],
  maxFiles: 2,
  maxLines: 40,
  review: "security",
  reasons: ["estimate"],
  unrouted: { agent: "claude", model: null },
};

async function scenario(commits: boolean, routed?: object) {
  const root = await mkdtemp(path.join(tmpdir(), "paws-empty-head-"));
  const bare = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  await exec("git", ["init", "--bare", "-b", "main", bare]);
  await exec("git", ["clone", bare, seed]);
  for (const config of ["user.email=paws@example.com", "user.name=Paws", "commit.gpgsign=false"])
    await exec("git", ["-C", seed, "config", ...config.split("=")]);
  await writeFile(path.join(seed, "README.md"), "paws demo\n");
  await mkdir(path.join(seed, ".agents"), { recursive: true });
  await writeFile(
    path.join(seed, ".agents", "closeout.yaml"),
    'specVersion: "0.1"\nitems:\n  - id: test\n    kind: command\n    gate: beforePR\n    exec: ["true"]\n    timeoutSeconds: 30\n',
  );
  await writeFile(
    path.join(seed, ".agents", "paws.yaml"),
    "version: 1\nprobes:\n  - id: contract\n    summary: No removed route.\n    probe: .agents/probe.ts\n    failOn: P1\n    onFail: approve\n",
  );
  await writeFile(path.join(seed, ".agents", "probe.ts"), "process.exit(0);\n");
  await exec("git", ["-C", seed, "add", "."]);
  await exec("git", ["-C", seed, "commit", "-m", "init"]);
  await exec("git", ["-C", seed, "push", "origin", "HEAD:main"]);
  const pawsRoot = path.join(root, "paws");
  const shared = await pgliteDb();
  const db = postgresDb(shared);
  const clock: Clock = { now: () => Date.now(), mono: () => Math.floor(performance.now()) };
  const jobs = new JobLoop(db, clock);
  const outbox = new OutboxDispatcher(db, clock);
  const tracker = createFakeTracker([
    {
      linearIssueId: "issue",
      identifier: "ACME-7",
      title: "Settings",
      description: null,
      subIssues: [],
    },
  ]);
  const checksRuns: string[] = [];
  const checksRoutes: unknown[] = [];
  const gates: string[] = [];
  const gateRoutes: unknown[] = [];
  const runner = cloneRunner(
    repository,
    async (options: RunAgentOptions): Promise<RunAgentResult> => {
      if (options.checkpoint !== false) {
        const runId = (await getWorkItem(db, (await listWorkItems(db))[0]!.id))!.currentRunId!;
        if (routed)
          await db.transaction(function* (q) {
            const stored = (yield* getRunProfileSteps(q, runId)) as object;
            yield* saveRunProfileSteps(q, runId, { ...stored, ...routed }, Date.now());
          });
        return { ...(await runAgent(options)), closeoutReport: EMPTY };
      }
      checksRuns.push(options.runId);
      checksRoutes.push(options.closeoutRoute);
      return {
        role: "implementer",
        stopReason: "end_turn",
        timedOut: false,
        cancelled: false,
        authRequired: false,
        agentExited: true,
        closeoutReport: EMPTY,
      };
    },
  );
  const launch: AgentLaunch = (launched) => {
    const scriptPath = path.join(root, `script-${crypto.randomUUID()}.json`);
    const file = path.join(runnerCheckout(pawsRoot, launched.itemId), "feature.txt");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        steps: [
          ...(commits ? [{ type: "fs_write", path: file, content: "new\n" }] : []),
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
    home: path.join(root, "home"),
    tracker,
    publicUrl: "https://paws.example",
    repositories: [{ ...repository, remoteUrl: bare }],
    githubForRepository: forGitHub(() => ({
      appId: "1",
      installationId: "2",
      privateKeyPem: privateKey as string,
      client: githubClient(bare, github, [], repository),
    })),
    launch,
    remoteExecution: { agentForItem: () => runner, agentForSession: () => runAgent },
    closeoutGate: (options) => {
      const gate = createCloseoutGate(options);
      const record = (request: { headSha: string; route?: unknown }) => {
        gates.push(request.headSha);
        gateRoutes.push(request.route);
      };
      return {
        run: (request) => (record(request), gate.run(request)),
        decide: (request) => (record(request), gate.decide(request)),
      };
    },
  });
  const flush = async () => {
    for (let round = 0; round < 20; round++) {
      const claimed = await outbox.tick();
      await outbox.idle();
      if (claimed.length === 0) return;
    }
  };
  await orchestrator.onLinearEvent(event("created", null));
  await seedRows(db, (q) => q.orm.update(q.t.workItem).set({ delegatedBy: "delegator-1" }));
  const turn = jobs.tick();
  await attachRunnerLease(db);
  await turn;
  await flush();
  const item = (await listWorkItems(db))[0]!;
  return {
    db,
    item,
    checksRuns,
    checksRoutes,
    gates,
    gateRoutes,
    github,
    tracker,
    orchestrator,
    flush,
    close: async () => {
      await orchestrator.shutdown();
      await shared.$client.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("a turn that ends at its base completes without a question, a Linear line or Closeout", async () => {
  const s = await scenario(false);
  try {
    await waitFor(async () => (await getWorkItem(s.db, s.item.id))?.state === "completed");
    await s.flush();
    const item = (await getWorkItem(s.db, s.item.id))!;
    expect((await listWorkItemEventRows(s.db, s.item.id)).at(-1)).toMatchObject({
      fromState: "verifying",
      event: "answer_completed",
    });
    expect(await findOpenQuestion(s.db, "ses_1")).toBeNull();
    expect(s.tracker.questions).toEqual([]);
    expect(s.tracker.progress.some((update) => update.body.startsWith("Completed without"))).toBe(
      false,
    );
    expect(s.tracker.issueStateTypes.get("issue")).toBe("completed");
    expect((await getRun(s.db, item.currentRunId!))?.status).toBe("ended");
    expect(s.checksRuns).toEqual([]);
    expect(s.gates).toEqual([]);
    expect(s.github.opened).toEqual([]);
  } finally {
    await s.close();
  }
}, 120_000);

test("a head with a new commit and an empty Closeout report still asks the blocked Closeout question", async () => {
  const s = await scenario(true);
  try {
    expect((await getWorkItem(s.db, s.item.id))?.state).toBe("awaiting_input");
    const question = (await findOpenQuestion(s.db, "ses_1"))!;
    expect(question.reason).not.toBe("nothing_to_publish");
    expect(question.body).toContain("the runner's Closeout listed no checks");
    expect(s.checksRuns).toHaveLength(1);
    expect(s.gates.length).toBeGreaterThan(0);
    expect([...s.checksRoutes, ...s.gateRoutes].filter(Boolean)).toEqual([]);
  } finally {
    await s.close();
  }
}, 120_000);

test.each([
  ["a security route", { sources: { implementer: "route" }, route: ROUTE }, true],
  [
    "a full route",
    { sources: { implementer: "route" }, route: { ...ROUTE, review: "full" } },
    false,
  ],
  [
    "a disabled route",
    { sources: { implementer: "route" }, route: ROUTE, routeDisabled: "scope_exceeded" },
    false,
  ],
] as const)(
  "with %s the checks command and the local gate get the route as sent",
  async (_, routed, sent) => {
    const s = await scenario(true, {
      ...routed,
      repositoryConfig: { merge: { highRiskPaths: ["infra/**"] } },
    });
    try {
      const fields = {
        name: "feature",
        paths: ["feature.txt"],
        maxFiles: 2,
        maxLines: 40,
        highRiskGlobs: ["infra/**"],
      };
      expect(s.checksRoutes).toEqual([sent ? fields : undefined]);
      expect(s.gateRoutes.length).toBeGreaterThan(0);
      for (const route of s.gateRoutes)
        expect(route).toEqual(sent ? { ...fields, review: "security" } : undefined);
    } finally {
      await s.close();
    }
  },
  120_000,
);

async function attachRunnerLease(db: Db): Promise<void> {
  await waitFor(async () => {
    const item = (await listWorkItems(db))[0];
    return (item?.currentRunId ? await getRun(db, item.currentRunId) : null)?.status === "active";
  });
  const run = (await getRun(db, (await listWorkItems(db))[0]!.currentRunId!))!;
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

function event(action: "created" | "prompted", body: string | null): AcceptedLinearEvent {
  return {
    dedupeKey: `${action}:issue`,
    deliveryId: null,
    source: "webhook",
    action,
    sessionId: "ses_1",
    issueId: "issue",
    activityId: action === "prompted" ? "answer" : null,
    actorId: action === "prompted" ? "user-linear" : null,
    body,
    signal: null,
    updatedAtMs: Date.now(),
    payload:
      action === "prompted" ? JSON.stringify({ agentSession: { creatorId: "user-linear" } }) : "{}",
  };
}
