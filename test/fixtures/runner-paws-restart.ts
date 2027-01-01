import "../host-addresses";
import { agentsYaml, PINNED_AGENTS } from "../fixture-agents";
import { parseRepositoryConfig } from "../../src/repository-config";
import { readUpstreamFrom } from "./upstream-reads";
import { acceptedBundles, directGitRelay, publishingTo } from "../run-bundle-fake";
import { bindFixtureAccounts } from "../pglite-fixtures";
import { boundHeartbeat, boundResultSubmissions } from "../bound-runner-account";
import { migratedHome } from "../helpers";
import assert from "node:assert/strict";
import { and, eq, inArray, isNotNull, type SQL } from "drizzle-orm";
import { offerFixtureModels, seed, shareIssueVmRunners } from "../pglite-fixtures";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spyOn } from "bun:test";
import * as acp from "../../src/acp";
import * as closeoutSpec from "../../src/closeout-spec";
import * as executionRecords from "../../src/executions";
import * as loop from "../../src/loop";
import { startPaws } from "../../src/index";
import {
  beginImplementRun,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  enqueueJob,
  getWorkItem,
  insertQueuedItem,
  listWorkItems,
  putWorkspaceUser,
  setJournalSink,
  type Q,
} from "../../src/db";
import { JOB_KIND } from "../../src/core";
import { createFakeGitHub } from "../../packages/plugin-github/src/github";
import { createRemoteAgentRunner } from "../../src/runner-backend";
import { createRunnerControl } from "../../src/runner-control";
import { createRunnerHealth } from "../../src/runner-health";
import { createRunnerPlacement } from "../../src/runner-placement";
import { RunnerRequestError } from "../../src/runner-daemon";
import { readRunnerJob } from "../../src/runner-execution";
import type { RunnerCommand, RunnerResult } from "../../src/runner-protocol";
import { createRunnerResults } from "../../src/runner-results";
import { openRunnerRuntime } from "../../src/runner-runtime";
import { createRunnerWork, RUNNER_LIVE_GRACE_MS, runnerFailureStatus } from "../../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { githubClient } from "../e2e-harness";
import { workspaceAdmission } from "../fake-workspace";
import { runtimeProcess } from "./runner-runtime-process";
import { ownAgents, ownInferenceProviders } from "../plugin-sources";
import { postedTexts } from "../start-work";
import { waitFor } from "../wait-for";
import { forGitHub } from "../github-repository";

setJournalSink(() => {});
process.umask(0o022);
const root = process.argv[2]!;
const home = join(root, "paws");
const source = join(root, "source");
const origin = join(root, "origin.git");
const remoteUrl = "https://github.com/pmdroid/paws-demo.git";
const identity = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
Object.assign(process.env, identity);
const realGit = acp.git;
const git = (args: string[]) =>
  realGit(args, { env: { ...process.env, ...identity } }).then((s) => s.trim());
spyOn(closeoutSpec, "useGitReader").mockImplementation(() => {});
spyOn(acp, "git").mockImplementation((args, options) =>
  realGit(
    args.map((arg) => (arg === remoteUrl ? origin : arg)),
    {
      ...options,
      env: { ...(options?.env ?? process.env), ...identity, GIT_ALLOW_PROTOCOL: "file" },
    },
  ),
);
globalThis.fetch = Object.assign(
  async () => {
    throw new Error("External HTTP is forbidden");
  },
  { preconnect() {} },
);
await git(["init", "-b", "main", source]);
mkdirSync(join(source, ".agents/skills/review"), { recursive: true });
writeFileSync(
  join(source, ".agents/skills/review/SKILL.md"),
  "Review the candidate and report findings.\n",
);
writeFileSync(
  join(source, ".agents/closeout.yaml"),
  JSON.stringify({
    specVersion: "0.1",
    items: [
      {
        id: "review",
        kind: "review",
        gate: "beforePR",
        skill: ".agents/skills/review/SKILL.md",
        independence: { differentSession: true, differentModel: true },
        failOn: "P1",
      },
    ],
  }),
);
writeFileSync(join(source, ".agents/paws.yaml"), agentsYaml(PINNED_AGENTS));
writeFileSync(join(source, "app.txt"), "base\n");
await git(["-C", source, "add", "."]);
await git(["-C", source, "commit", "-m", "Base"]);
const base = await git(["-C", source, "rev-parse", "HEAD"]);
await git(["clone", "--bare", source, origin]);
writeFileSync(join(source, "app.txt"), "candidate\n");
await git(["-C", source, "commit", "-am", "Candidate"]);
const head = await git(["-C", source, "rev-parse", "HEAD"]);
await git(["-C", source, "bundle", "create", join(root, "candidate.bundle"), "HEAD", `^${base}`]);
mkdirSync(home, { recursive: true });
await migratedHome(home);

const github = createFakeGitHub();
let services!: {
  work: ReturnType<typeof createRunnerWork>;
  results: ReturnType<typeof createRunnerResults>;
  health: ReturnType<typeof createRunnerHealth>;
};
let orchestrator!: ReturnType<typeof loop.attachOrchestrator>;
const { createRunnerKind, registerExecutionEvents } = executionRecords;
spyOn(executionRecords, "createRunnerKind").mockImplementation((options) =>
  createRunnerKind({ ...options, work: async () => services.work }),
);
spyOn(executionRecords, "registerExecutionEvents").mockImplementation((store, jobs) =>
  registerExecutionEvents(store, jobs, async () => ({
    ...services,
    handlers: orchestrator.reviewerEvents,
  })),
);
const attach = loop.attachOrchestrator;
spyOn(loop, "attachOrchestrator").mockImplementation((options) => {
  const { store, jobs, outbox } = options;
  const work = createRunnerWork({
    store: store,
    eventKey: Buffer.alloc(32, 7),
  });
  const results = createRunnerResults({ store: store, work });
  const health = createRunnerHealth({ store: store, work });
  boundHeartbeat(store, work);
  boundResultSubmissions(store, results, health);
  services = { work, results, health };
  const backend = createRemoteAgentRunner({
    store: store,
    instanceId: jobs.options.instanceId!,
    work,
    results,
    health,
    placement: createRunnerPlacement({ store: store }),
    pollIntervalMs: 5,
    async fetchCandidate(input) {
      await git(["-C", input.mirror, "fetch", origin, input.candidateSha]);
      await git(["-C", input.mirror, "update-ref", input.ref, input.candidateSha]);
    },
    transcripts: {
      async download(runId) {
        return Buffer.from(transcripts.get(runId) ?? "");
      },
    },
  });
  orchestrator = attach({
    readRepositoryConfig: async () => parseRepositoryConfig(agentsYaml(PINNED_AGENTS)),
    store: store,
    jobs,
    outbox,
    pawsRoot: home,
    home,
    admission: workspaceAdmission(store),
    outboxWaitMs: 50,
    repositories: [{ owner: "pmdroid", repo: "paws-demo", remoteUrl }],
    repositoryToken: async () => "fixture",
    githubForRepository: forGitHub(() => ({
      appId: "",
      installationId: "",
      privateKeyPem: "",
      tokenProvider: { mode: "token", tokenFor: async () => "fixture" },
      client: githubClient(origin, github),
    })),
    remoteExecution: {
      agentForItem: backend.forItem,
      readCommand: (at) => executionRecords.readRunnerCommand(store, { results }, at),
      cancelItem: (id) => backend.cancelItem(id),
    },
    launch() {
      return { command: "/forbidden-local-agent", args: [] };
    },
  });
  return orchestrator;
});
const transcripts = new Map<string, string>();
const start = () =>
  startPaws(
    {
      PAWS_HOME: home,
      PAWS_PORT: "0",
    },
    {
      refreshRepositories: false,
      ownAgents: ownAgents(),
      inferenceProviders: ownInferenceProviders(),
    },
  );
let paws = await start();
await paws.ready;
const userId = await putWorkspaceUser(paws.store, {
  id: workspaceId(),
  linearUserId: "owner",
  name: "Owner",
  email: "owner@example.invalid",
});
const workspace = await consumeWorkspaceBootstrap(paws.store, {
  id: workspaceId(),
  organizationId: "org",
  name: "Fixture",
  userId,
  tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(paws.store, "org", Date.now())),
  now: Date.now(),
});
await seed(paws.store, (q) =>
  q.orm
    .insert(q.t.workspaceRepository)
    .values({ workspaceId: workspace.id, repository: "pmdroid/paws-demo", teamId: "team" }),
);
readUpstreamFrom(remoteUrl, origin);
const control = createRunnerControl({
  store: paws.store,
  disconnect() {},
});
const enrollment = { name: "fixture" };
const { runnerId } = await control.enroll({
  ...enrollment,
  token: (
    await control.createEnrollment(
      {
        workspaceId: workspace.id,
        userId,
        role: "admin",
        authenticatedAt: Date.now(),
        teamIds: [],
      },
      enrollment,
    )
  ).token,
});
await seed(
  paws.store,
  (q) =>
    q.orm
      .update(q.t.runner)
      .set({ status: "active", isolation: "issue_vm" })
      .where(eq(q.t.runner.id, runnerId)),
  (q) =>
    q.orm.insert(q.t.runnerAgentPolicy).values([
      { runnerId, agent: "claude" },
      { runnerId, agent: "codex" },
    ]),
);
await shareIssueVmRunners(paws.store);

let down = false;
let offlineCalls = 0;
let duplicateEvents = 0;
const lostEventReceipts = new Set<string>();
const reachable = () => {
  if (down) {
    offlineCalls++;
    throw new RunnerRequestError(503, "POST", "/fixture");
  }
};
let pending: RunnerCommand[] = [];
const commands = new Map<string, RunnerCommand>();
const accepted: RunnerResult[] = [];
const executions = new Map<string, string>();
const finished = new Set<string>();
const stopped = new Set<string>();
let stops = 0;
const errors: string[] = [];
const runnerRoot = join(root, "runner");
mkdirSync(runnerRoot, { mode: 0o700 });
const spool = {
  root: join(runnerRoot, "spool"),
  runnerUid: process.getuid!(),
};
const resultFiles = {
  root: join(runnerRoot, "results"),
  runnerUid: process.getuid!(),
};
for (const directory of [spool.root, resultFiles.root]) {
  mkdirSync(directory);
  chmodSync(directory, 0o700);
}
const paired = {
  phase: "paired" as const,
  runnerId,
  workspaceId: workspace.id,
  fingerprint: "fixture",
  expiresAt: Date.now() + 3_600_000,
};
function result(command: RunnerCommand, executionId: string) {
  assert("profile" in command && command.profile.model, "Fixture commands need a pinned model");
  return {
    executionId,
    commandId: command.id,
    role: command.type === "review" ? ("reviewer" as const) : ("implementer" as const),
    stopReason: "end_turn" as const,
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    identity: {
      session: `session-${command.id}`,
      model: command.profile.model,
      provider: "fixture",
    },
  };
}
let preparing = false;
let releasePreparation: (() => void) | undefined;
let preparationGate: Promise<void> | undefined;
let releaseCleanup: (() => void) | undefined;
let cleanupGate: Promise<void> | undefined;
let cleanupEntered = false;
await bindFixtureAccounts(paws.store, runnerId);
await offerFixtureModels(paws.store, runnerId, "claude", ["implement-model"]);
await offerFixtureModels(paws.store, runnerId, "codex", ["review-model"]);
let heartbeats = 0;
const runtimeOptions: Parameters<typeof openRunnerRuntime>[0] = {
  root: runnerRoot,
  spool,
  results: resultFiles,
  repositoryRoot: join(runnerRoot, "repositories"),
  home: runnerRoot,
  resultRetryMs: 0,
  onError: (e) => errors.push(e.message),
  networkGit: async (input) => {
    if (input.operation === "clone") await git(["clone", "--bare", origin, input.dest!]);
    else await git(["-C", input.dest!, "fetch", origin, "+refs/heads/*:refs/heads/*"]);
  },
  broker: {
    async start(id) {
      const { command } = readRunnerJob(spool, id);
      assert(!executions.has(command.id), "a command must start only one worker");
      executions.set(command.id, id);
      const directory = join(resultFiles.root, id);
      mkdirSync(directory);
      chmodSync(directory, 0o700);
      writeFileSync(join(directory, "events.jsonl"), "", { mode: 0o600 });
      chmodSync(join(directory, "events.jsonl"), 0o600);
      return { alreadyAdmitted: false };
    },
    async stop(id) {
      if (cleanupGate) cleanupEntered = true;
      await cleanupGate;
      stopped.add(id);
      if (!finished.has(id)) stops++;
    },
    alive: (id) => !finished.has(id) && !stopped.has(id),
  },
  daemon: {
    ...acceptedBundles(async (handedOver, bundle, owner) => {
      reachable();
      const items = await listWorkItems(paws.store);
      const item = items.find((i) => "runId" in owner && i.currentRunId === owner.runId)!;
      return publishingTo(origin, `refs/heads/${item.branchName}`)(handedOver, bundle, owner);
    }),
    gitRelay: {
      async open(target) {
        if (preparationGate) {
          preparing = true;
          await preparationGate;
        }
        reachable();
        return directGitRelay().open(target);
      },
    },
    status: () => paired,
    async heartbeat(runtimes, agents, live) {
      reachable();
      heartbeats++;
      return await services.work.heartbeat(
        runnerId,
        { runnerVersion: "9.0.0" },
        runtimes,
        agents,
        live,
      );
    },
    async pollCommands() {
      reachable();
      for (const envelope of await services.work.commands(runnerId)) {
        const command = envelope.payload as RunnerCommand;
        commands.set(command.id, command);
        if (command.type === "probe") {
          await services.work.acknowledge(runnerId, command.id);
          await services.health.submit(runnerId, result(command, workspaceId()));
        } else if (!pending.some((c) => c.id === command.id)) pending.push(command);
      }
      return { commands: pending, rejected: [] };
    },
    pendingCommands: () => pending,
    async acknowledgeCommand(id) {
      reachable();
      await services.work.acknowledge(runnerId, id);
      pending = pending.filter((c) => c.id !== id);
    },
    async issueRunGrant(runId, request) {
      reachable();
      try {
        return await services.work.issueGrant({ runnerId, runId, ...request });
      } catch (error) {
        throw new RunnerRequestError(
          runnerFailureStatus(error),
          "POST",
          "/grant",
          0,
          String(error),
        );
      }
    },
    async sendEvent(event, token) {
      reachable();
      const receipt = await services.work.event({ runnerId, token, ...event });
      if (receipt.duplicate) duplicateEvents++;
      if (
        !(event.event.type === "progress" && event.event.preparation) &&
        !lostEventReceipts.has(`${event.runId}:${event.generation}`)
      ) {
        lostEventReceipts.add(`${event.runId}:${event.generation}`);
        throw new RunnerRequestError(503, "POST", "/events");
      }
      return receipt;
    },
    async answers() {
      reachable();
      return { answers: [] };
    },
    async postResult(runId, generation, value, token) {
      reachable();
      const receipt = await services.results.submit({
        runnerId,
        runId,
        generation,
        result: value,
        token,
      });
      if (!receipt.duplicate) accepted.push(value);
      if (!receipt.duplicate) throw new RunnerRequestError(503, "POST", "/result");
      return receipt;
    },
    async uploadArtifact() {
      throw new Error("Unexpected artifact");
    },
    async uploadTranscript(runId, chunk) {
      reachable();
      const previous = transcripts.get(runId) ?? "";
      const bytes = Buffer.from(chunk.data, "base64").toString();
      transcripts.set(runId, previous + bytes);
      return { offset: chunk.offset, duplicate: false };
    },
    async finishTranscript() {
      reachable();
      return { uri: "transcript" };
    },
  },
};
const runnerRestart = process.argv[3];
let runtime = runnerRestart
  ? await runtimeProcess(runtimeOptions)
  : await openRunnerRuntime(runtimeOptions);

async function commandRows(where: (q: Q) => SQL | undefined) {
  const rows = await paws.store.run((q) =>
    q.all(q.orm.select({ id: q.t.runnerCommand.id }).from(q.t.runnerCommand).where(where(q))),
  );
  return rows.length;
}

async function until(label: string, done: () => boolean | Promise<boolean>) {
  await waitFor(
    async () => {
      if (await done()) return true;
      await runtime.tick();
      return false;
    },
    {
      timeoutMs: 60_000,
      what: label,
      observe: async () => ({
        errors,
        items: await listWorkItems(paws.store),
        commands: [...commands.values()],
        activities: await postedTexts(paws.store),
      }),
    },
  );
}
async function addItem(id: string) {
  await insertQueuedItem(paws.store, { id, now: Date.now() });
  await seed(paws.store, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ ownerUserId: userId, linearIssueId: null, sessionKey: null })
      .where(eq(q.t.workItem.id, id)),
  );
  await seed(paws.store, (q) =>
    q.orm.insert(q.t.workStart).values({
      itemId: id,
      workspaceId: workspace.id,
      idempotencyKey: `start:${id}`,
      mode: "code",
      proposedBy: userId,
      proposedAt: Date.now(),
      startedBy: userId,
      startedAt: Date.now(),
    }),
  );
  await bindWorkItemRepository(paws.store, id, {
    owner: "pmdroid",
    repo: "paws-demo",
    remoteUrl,
  });
  const { run } = await beginImplementRun(paws.store, id, Date.now(), undefined, "claude");
  await enqueueJob(paws.store, {
    queue: JOB_KIND.resume,
    payload: { itemId: id, runId: run.id, freshSession: true },
  });
  return id;
}
function activeCommand(type: string) {
  return [...commands.values()].find(
    (c) =>
      c.type === type &&
      executions.has(c.id) &&
      !stopped.has(executions.get(c.id)!) &&
      !accepted.some((r) => r.commandId === c.id),
  );
}
function say(command: RunnerCommand, text: string) {
  const id = executions.get(command.id)!;
  appendFileSync(
    join(resultFiles.root, id, "events.jsonl"),
    JSON.stringify({
      type: "acp",
      event: { type: "permission", toolCallId: text, decision: "deny", reason: text, title: text },
    }) +
      "\n" +
      JSON.stringify({
        type: "acp",
        event: {
          type: "session_update",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      }) +
      "\n",
  );
}
function finish(command: RunnerCommand) {
  const id = executions.get(command.id)!;
  const candidate = command.type === "run";
  if (candidate)
    writeFileSync(
      join(resultFiles.root, id, "candidate.bundle"),
      readFileSync(join(root, "candidate.bundle")),
      { mode: 0o600 },
    );
  writeFileSync(
    join(resultFiles.root, id, "result.json"),
    JSON.stringify({
      executionId: id,
      commandId: command.id,
      run: result(command, id),
      ...(candidate ? { candidateSha: head } : {}),
      ...(command.type === "review" ? { reviewText: JSON.stringify({ findings: [] }) } : {}),
    }),
    { mode: 0o600 },
  );
  for (const file of command.type === "run" ? ["result.json", "candidate.bundle"] : ["result.json"])
    chmodSync(join(resultFiles.root, id, file), 0o600);
  finished.add(id);
}
async function readNotebook(command: RunnerCommand) {
  assert(command.type === "run");
  appendFileSync(
    join(resultFiles.root, executions.get(command.id)!, "events.jsonl"),
    JSON.stringify({
      ...{ type: "tool", name: "notebook", arguments: { notebook: "repository" } },
      requestId: crypto.randomUUID(),
    }) + "\n",
  );
  const answers = () =>
    paws.store.run((q) =>
      q.all(
        q.orm
          .select({ answer: q.t.runnerQuestionAnswer.answer })
          .from(q.t.runnerQuestionAnswer)
          .where(eq(q.t.runnerQuestionAnswer.runId, command.runId)),
      ),
    );
  await until("an answer from the notebook", async () => (await answers()).length > 0);
  const [first] = await answers();
  const { isError = false, text } = JSON.parse(first!.answer!) as {
    isError?: boolean;
    text: string;
  };
  assert(!isError, text);
}
async function restartMidTurn(command: RunnerCommand) {
  assert(command.type === "run" || command.type === "review");
  const execution = executions.get(command.id)!;
  // Why: Nobody follows a review while it runs, so its activity is only stored.
  const arrived = async () =>
    (await paws.store.run((q) => {
      const { runnerWork: w } = q.t;
      return q.one(
        q.orm
          .select({ n: command.type === "run" ? w.consumedSequence : w.lastSequence })
          .from(w)
          .where(eq(w.commandId, command.id)),
      );
    }))!.n;
  const previous = await arrived();
  say(command, `Before restart ${command.id}.`);
  await until("activity stored", async () => (await arrived()) > previous);
  await paws.stop();
  down = true;
  const offlineBefore = offlineCalls;
  await waitFor(
    async () => {
      await runtime.tick();
      return offlineCalls > offlineBefore;
    },
    { timeoutMs: 30_000, what: "the runner to reach Paws while it is down", observe: () => errors },
  );
  assert.equal(stops, 0);
  assert.equal(
    (runtime as Awaited<ReturnType<typeof openRunnerRuntime>>).status().active?.executionId,
    execution,
  );
  say(command, `After restart ${command.id}.`);
  finish(command);
  await runtime.tick();
  assert(!accepted.some((r) => r.commandId === command.id));
  paws = await start();
  await paws.ready;
  down = false;
  assert.equal((await getWorkItem(paws.store, command.itemId))?.recoveryAttempts, 0);
  await until("original result accepted", () => accepted.some((r) => r.commandId === command.id));
  assert.equal(executions.get(command.id), execution);
  assert.equal(accepted.filter((r) => r.commandId === command.id).length, 1);
  assert.equal(stops, 0);
}
try {
  if (runnerRestart) {
    const preparation = process.argv[4] === "preparing";
    if (preparation)
      preparationGate = new Promise<void>((resolve) => {
        releasePreparation = resolve;
      });
    const code = await addItem("runner-restart");
    await until("turn interrupted at requested phase", () =>
      preparation ? preparing : !!activeCommand("run"),
    );
    const old = [...commands.values()].find((c) => c.type === "run")!;
    assert(old.type === "run");
    const preparingRows = async () =>
      (await postedTexts(paws.store, "thought")).filter(
        ({ body }) => body === "Preparing the checkout and runtimes on fixture.",
      );
    await waitFor(async () => (await preparingRows()).length > 0, {
      what: "preparation thought before the agent reports activity",
    });
    const oldExecution = executions.get(old.id);
    const branch = (await getWorkItem(paws.store, code))?.branchName;
    assert(
      (await commandRows((q) =>
        and(eq(q.t.runnerCommand.id, old.id), isNotNull(q.t.runnerCommand.acknowledgedAt)),
      )) === 1,
    );
    await seed(paws.store, (q) =>
      q.orm
        .update(q.t.runnerCommand)
        .set({ acknowledgedAt: Date.now() - 2 * RUNNER_LIVE_GRACE_MS })
        .where(eq(q.t.runnerCommand.id, old.id)),
    );
    const beforeHeartbeat = heartbeats;
    const beforeExecutions = executions.size;
    const beforeAccepted = accepted.length;
    cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let opened = false;
    let reopening: Promise<Awaited<ReturnType<typeof runtimeProcess>>>;
    if (runnerRestart === "crash") {
      await (runtime as Awaited<ReturnType<typeof runtimeProcess>>).crash();
      releasePreparation?.();
      preparationGate = undefined;
      reopening = runtimeProcess(runtimeOptions).then((value) => {
        opened = true;
        return value;
      });
    } else {
      const stopping = runtime.stop();
      releasePreparation?.();
      preparationGate = undefined;
      reopening = stopping
        .then(() => runtimeProcess(runtimeOptions))
        .then((value) => {
          opened = true;
          return value;
        });
    }
    await waitFor(() => cleanupEntered, {
      timeoutMs: 30_000,
      what: "restart to reach broker cleanup",
    });
    runtime = await reopening;
    assert(opened, "restart keeps heartbeats running while cleanup is unconfirmed");
    for (let i = 0; i < 5; i++) await runtime.tick();
    assert(heartbeats > beforeHeartbeat, "heartbeats continue while cleanup is unconfirmed");
    assert.equal(executions.size, beforeExecutions, "no new worker before confirmed cleanup");
    assert.equal(accepted.length, beforeAccepted);
    releaseCleanup!();
    cleanupGate = undefined;
    await until(
      "replacement implementation",
      () => !!activeCommand("run") && activeCommand("run")!.id !== old.id,
    );
    const replacement = activeCommand("run")!;
    assert(replacement.type === "run");
    assert.equal((await getWorkItem(paws.store, code))?.branchName, branch);
    assert(!accepted.some((r) => r.commandId === old.id));
    assert(replacement.generation > old.generation);
    assert.equal(replacement.runId, old.runId);
    assert.equal((await preparingRows()).length, 1);
    assert.notEqual((await getWorkItem(paws.store, code))?.state, "failed");
    if (oldExecution) assert(stops > 0, "old worker must be stopped before replacement");
    finish(replacement);
    await until("reviewer after recovery", () => !!activeCommand("review"));
    finish(activeCommand("review")!);
    await until("pull request after recovery", () => github.opened.length === 1);
    assert.equal((await getWorkItem(paws.store, code))?.acceptedHead, head);
    const activities = (await postedTexts(paws.store)).map(({ body }) => body);
    assert(activities.some((body) => body.includes("continuing from the branch")));
    assert(!activities.some((body) => body.includes("The runner stopped this run")));
    console.log("runner restart integration passed");
  } else {
    const code = await addItem("code");
    await until("implementer running", () => !!activeCommand("run"));
    await readNotebook(activeCommand("run")!);
    await restartMidTurn(activeCommand("run")!);
    await until("reviewer running", () => !!activeCommand("review"));
    await restartMidTurn(activeCommand("review")!);
    await until("one pull request published", () => github.opened.length === 1);
    assert.equal(github.opened.length, 1);
    assert.equal((await getWorkItem(paws.store, code))?.acceptedHead, head);
    assert.equal(stops, 0);
    assert.equal(await commandRows((q) => eq(q.t.runnerCommand.kind, "cancel")), 0);
    assert.equal(executions.size, 2);
    assert.equal(await commandRows((q) => inArray(q.t.runnerCommand.kind, ["run", "review"])), 2);
    assert.equal(accepted.length, 2);
    assert(duplicateEvents >= 2, "lost event receipts must replay across restarts");
    for (const value of accepted) {
      assert.equal(value.stopReason, "end_turn");
      assert.equal(value.cancelled, false);
      assert.equal(value.agentExited, true);
      assert.equal(
        (
          await paws.store.run((q) =>
            q.all(
              q.orm
                .select({ commandId: q.t.runnerResult.commandId })
                .from(q.t.runnerResult)
                .where(eq(q.t.runnerResult.commandId, value.commandId)),
            ),
          )
        ).length,
        1,
      );
    }
    const activities = await postedTexts(paws.store);
    for (const command of [...commands.values()].filter(
      (c) => executions.has(c.id) && c.type !== "review",
    )) {
      for (const prefix of ["Before", "After"]) {
        const text = `${prefix} restart ${command.id}.`;
        assert.equal(
          activities.filter(({ body }) => body === text).length,
          1,
          `${command.type} ${text}`,
        );
      }
    }
    console.log("restart integration passed");
  }
} finally {
  await paws.stop();
  await runtime.stop();
}
