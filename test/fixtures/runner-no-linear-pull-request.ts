import { acceptedBundles } from "../run-bundle-fake";
import { bindFixtureAccounts, offerFixtureModels, seed } from "../pglite-fixtures";
import { boundHeartbeat, boundResultSubmissions } from "../bound-runner-account";
import { migratedHome } from "../helpers";
import assert from "node:assert/strict";
import { eq, isNotNull } from "drizzle-orm";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spyOn } from "bun:test";
import * as acp from "../../src/acp";
import * as closeoutSpec from "../../src/closeout-spec";
import * as loop from "../../src/loop";
import { startPaws } from "../../src/index";
import {
  commandInstance,
  getWorkItem,
  listOutbox,
  listWorkItems,
  setJournalSink,
  standaloneTeamId,
} from "../../src/db";
import { createFakeGitHub } from "../../src/github";
import { createRemoteAgentRunner } from "../../src/runner-backend";
import { createRunnerControl } from "../../src/runner-control";
import { createRunnerHealth } from "../../src/runner-health";
import { createRunnerKey, initializeRunnerAuthority } from "../../src/runner-identity";
import { createRunnerPlacement } from "../../src/runner-placement";
import { readRunnerJob } from "../../src/runner-execution";
import type { RunnerCommand } from "../../src/runner-protocol";
import { createRunnerResults } from "../../src/runner-results";
import { openRunnerRuntime } from "../../src/runner-runtime";
import { createRunnerWork } from "../../src/runner-work";
import { createAdmission, workspaceAdmitsStarts } from "../../src/scheduler";
import { saveAndStartWork } from "../../src/work-start";
import { workspaceId } from "../../src/workspace";
import { githubClient } from "../e2e-harness";
import { waitFor } from "../wait-for";

// Paws starts with no Linear settings. Work started in Paws, with no issue, runs on the starter's
// runner through the real runner runtime and ends in a pull request.
setJournalSink(() => {});
process.umask(0o022);
const root = process.argv[2]!;
const home = join(root, "paws");
const source = join(root, "source");
const origin = join(root, "origin.git");
const remoteUrl = "https://github.com/acme/widgets.git";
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
// Closeout reads repository files from the local mirror the orchestrator keeps.
spyOn(closeoutSpec, "useGitReader").mockImplementation(() => {});
// Every GitHub Git operation goes to the disposable bare repository.
spyOn(acp, "git").mockImplementation((args, options) =>
  realGit(
    args.map((arg) => (arg === remoteUrl ? origin : arg)),
    {
      ...options,
      env: { ...(options?.env ?? process.env), ...identity, GIT_ALLOW_PROTOCOL: "file" },
    },
  ),
);
// Nothing may reach Linear, GitHub or any other service.
const requests: string[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    requests.push(String(input instanceof Request ? input.url : input));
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
const signing = generateKeyPairSync("ed25519");
let services!: {
  work: ReturnType<typeof createRunnerWork>;
  results: ReturnType<typeof createRunnerResults>;
  health: ReturnType<typeof createRunnerHealth>;
};
let orchestrator!: ReturnType<typeof loop.attachOrchestrator>;
let trackerAtStartup: unknown = "unset";
const attach = loop.attachOrchestrator;
spyOn(loop, "attachOrchestrator").mockImplementation((options) => {
  const { store, jobs, outbox } = options;
  trackerAtStartup = options.tracker ?? null;
  const work = createRunnerWork({
    store,
    keyId: "fixture",
    privateKey: signing.privateKey,
    eventKey: Buffer.alloc(32, 7),
  });
  const results = createRunnerResults({ store, work });
  const health = createRunnerHealth({ store, work });
  boundHeartbeat(store, work);
  boundResultSubmissions(store, results, health);
  services = { work, results, health };
  const backend = createRemoteAgentRunner({
    store,
    instanceId: commandInstance(store)!,
    work,
    results,
    health,
    placement: createRunnerPlacement({ store }),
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
    store,
    jobs,
    outbox,
    pawsRoot: home,
    home,
    // What Paws passes with no Linear settings.
    tracker: options.tracker ?? null,
    // The publication check exactly as Paws wires it at startup.
    ...(options.publicationReady ? { publicationReady: options.publicationReady } : {}),
    // Admission as Paws wires it for a workspace that signs in with GitHub and has no Linear.
    admission: createAdmission({
      db: store,
      workspace: workspaceAdmitsStarts({ workspace: true, githubSignIn: true, linear: null }),
    }),
    outboxWaitMs: 50,
    repositories: [{ owner: "acme", repo: "widgets", remoteUrl }],
    repositoryToken: async () => "fixture",
    githubForRepository: () => ({
      appId: "",
      installationId: "",
      privateKeyPem: "",
      tokenProvider: { mode: "token", tokenFor: async () => "fixture" },
      client: githubClient(origin, github),
    }),
    remoteExecution: {
      agentForItem: backend.forItem,
      agentForSession() {
        throw new Error("Unexpected routing helper");
      },
      cancelItem: (id) => backend.cancelItem(id),
      runInProgress: async (id) => backend.runInProgress(id),
    },
    launch() {
      return { command: "/forbidden-local-agent", args: [] };
    },
  });
  return orchestrator;
});
const transcripts = new Map<string, string>();
const paws = await startPaws(
  {
    PAWS_HOME: home,
    PAWS_PORT: "0",
    PAWS_DEFAULT_IMPLEMENTER_AGENT: "claude",
    PAWS_DEFAULT_IMPLEMENTER_MODEL: "implement-model",
    PAWS_DEFAULT_REVIEWER_AGENT: "codex",
    PAWS_DEFAULT_REVIEWER_MODEL: "review-model",
  },
  { refreshAgentCatalog: false, refreshRepositories: false },
);
await paws.ready;
assert.equal(trackerAtStartup, null, "Paws started with no Linear tracker");

// The workspace a GitHub sign-in claims: no Linear organization, its one team and members.
const now = Date.now();
const workspace = workspaceId();
const starter = workspaceId();
const colleague = workspaceId();
await seed(
  paws.store,
  (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: workspace, linearOrganizationId: null, name: "Acme", createdAt: now }),
  (q) =>
    q.orm.insert(q.t.workspaceUser).values([
      { id: starter, linearUserId: null, githubId: 1, name: "Ada", email: "ada@example.invalid" },
      { id: colleague, linearUserId: null, githubId: 2, name: "Bo", email: "bo@example.invalid" },
    ]),
  (q) =>
    q.orm.insert(q.t.workspaceMember).values(
      [starter, colleague].map((userId) => ({
        workspaceId: workspace,
        userId,
        role: userId === starter ? "member" : "admin",
        source: "invite",
        active: 1,
        checkedAt: now,
      })),
    ),
  (q) =>
    q.orm.insert(q.t.workspaceUserTeam).values(
      [starter, colleague].map((userId) => ({
        workspaceId: workspace,
        userId,
        teamId: standaloneTeamId(workspace),
      })),
    ),
  (q) =>
    q.orm.insert(q.t.repositoryCatalog).values({
      repository: "acme/widgets",
      owner: "acme",
      repo: "widgets",
      remoteUrl,
      defaultBranch: "main",
      refreshedAt: now,
    }),
  (q) =>
    q.orm.insert(q.t.workspaceRepository).values({
      workspaceId: workspace,
      teamId: standaloneTeamId(workspace),
      repository: "acme/widgets",
    }),
);
const control = createRunnerControl({
  store: paws.store,
  authority: await initializeRunnerAuthority(join(root, "issuer")),
  disconnect() {},
});
async function enroll(name: string, userId: string, role: "admin" | "member") {
  const enrollment = { name, csr: (await createRunnerKey(join(root, `client-${name}`))).csr };
  const { runnerId } = await control.enroll({
    ...enrollment,
    token: (
      await control.createEnrollment(
        { workspaceId: workspace, userId, role, authenticatedAt: Date.now(), teamIds: [] },
        enrollment,
      )
    ).token,
  });
  await seed(
    paws.store,
    (q) => q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    (q) =>
      q.orm.insert(q.t.runnerAgentPolicy).values([
        { runnerId, agent: "claude" },
        { runnerId, agent: "codex" },
      ]),
  );
  await bindFixtureAccounts(paws.store, runnerId);
  await offerFixtureModels(paws.store, runnerId, "claude", ["implement-model"]);
  await offerFixtureModels(paws.store, runnerId, "codex", ["review-model"]);
  return runnerId;
}
const runnerId = await enroll("starter", starter, "member");
// An admin's runner in the same workspace, online and ready, that never receives a command.
const adminRunnerId = await enroll("admin", colleague, "admin");

let pending: RunnerCommand[] = [];
const commands = new Map<string, RunnerCommand>();
const executions = new Map<string, string>();
const finished = new Set<string>();
const stopped = new Set<string>();
const errors: string[] = [];
const runnerRoot = join(root, "runner");
mkdirSync(runnerRoot, { mode: 0o700 });
const spool = {
  root: join(runnerRoot, "spool"),
  runnerUid: process.getuid!(),
  agentGid: process.getgid!(),
};
const resultFiles = {
  root: join(runnerRoot, "results"),
  agentUid: process.getuid!(),
  resultsGid: process.getgid!(),
};
for (const directory of [spool.root, resultFiles.root]) {
  mkdirSync(directory);
  chmodSync(directory, directory === resultFiles.root ? 0o770 : 0o750);
}
const paired = {
  phase: "paired" as const,
  runnerId,
  workspaceId: workspace,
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
const runtime = await openRunnerRuntime({
  root: runnerRoot,
  spool,
  results: resultFiles,
  repositoryRoot: join(runnerRoot, "repositories"),
  home: runnerRoot,
  resultRetryMs: 0,
  onError: (e) => errors.push(e.message),
  networkGit: async (input) => {
    if (input.operation === "clone") await git(["clone", "--bare", origin, input.dest!]);
    else if (input.operation === "fetch")
      await git(["-C", input.dest!, "fetch", origin, "+refs/heads/*:refs/heads/*"]);
    else await git(["-C", input.cwd, "push", origin, input.refspec!]);
  },
  broker: {
    async start(id) {
      const { command } = readRunnerJob(spool, id);
      assert(!executions.has(command.id), "a command must start only one worker");
      executions.set(command.id, id);
      const directory = join(resultFiles.root, id);
      mkdirSync(directory);
      chmodSync(directory, 0o750);
      writeFileSync(join(directory, "events.jsonl"), "", { mode: 0o640 });
      chmodSync(join(directory, "events.jsonl"), 0o640);
      return { alreadyAdmitted: false };
    },
    async stop(id) {
      stopped.add(id);
    },
    alive: (id) => !finished.has(id) && !stopped.has(id),
  },
  daemon: {
    ...acceptedBundles(),
    status: () => paired,
    async heartbeat(skills, runtimes, agents, live) {
      // Both runners report in; only the starter's runner runs commands.
      await services.work.heartbeat(
        adminRunnerId,
        1,
        { runnerVersion: "9.0.0" },
        undefined,
        skills,
        runtimes,
        agents,
        live,
      );
      return await services.work.heartbeat(
        runnerId,
        1,
        { runnerVersion: "9.0.0" },
        undefined,
        skills,
        runtimes,
        agents,
        live,
      );
    },
    async pollCommands() {
      for (const envelope of await services.work.commands(runnerId)) {
        const command = JSON.parse(
          Buffer.from(envelope.payload, "base64url").toString(),
        ) as RunnerCommand;
        commands.set(command.id, command);
        if (command.type === "probe") {
          await services.work.acknowledge(runnerId, command.id);
          await services.health.submit(runnerId, result(command, workspaceId()));
        } else if (!pending.some((c) => c.id === command.id)) pending.push(command);
      }
      return { commands: pending, rejected: [], deniedRepositories: [] };
    },
    pendingCommands: () => pending,
    async acknowledgeCommand(id) {
      await services.work.acknowledge(runnerId, id);
      pending = pending.filter((c) => c.id !== id);
    },
    async issueRunGrant(runId, request) {
      return await services.work.issueGrant({ runnerId, runId, ...request });
    },
    async sendEvent(event, token) {
      return await services.work.event({ runnerId, token, ...event });
    },
    async answers() {
      return { answers: [] };
    },
    async postResult(runId, generation, value, token) {
      return await services.results.submit({ runnerId, runId, generation, result: value, token });
    },
    async repositoryCredential(runId) {
      const item = (await listWorkItems(paws.store)).find((i) => i.currentRunId === runId)!;
      return {
        token: "fixture",
        expiresAt: Date.now() + 60_000,
        remoteUrl,
        branch: item.branchName,
      };
    },
    async renewCertificate() {
      return paired;
    },
    async uploadArtifact() {
      throw new Error("Unexpected artifact");
    },
    async uploadTranscript(runId, chunk) {
      const previous = transcripts.get(runId) ?? "";
      transcripts.set(runId, previous + Buffer.from(chunk.data, "base64").toString());
      return { offset: chunk.offset, duplicate: false };
    },
    async finishTranscript() {
      return { uri: "transcript" };
    },
  },
});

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
        commands: [...commands.values()].map((c) => ({ id: c.id, type: c.type })),
        activities: (await listOutbox(paws.store)).map((row) => row.payload),
      }),
    },
  );
}
function activeCommand(type: string) {
  return [...commands.values()].find(
    (c) =>
      c.type === type &&
      executions.has(c.id) &&
      !stopped.has(executions.get(c.id)!) &&
      !finished.has(executions.get(c.id)!),
  );
}
function finish(command: RunnerCommand) {
  const id = executions.get(command.id)!;
  const candidate = command.type === "run";
  if (candidate)
    writeFileSync(
      join(resultFiles.root, id, "candidate.bundle"),
      readFileSync(join(root, "candidate.bundle")),
      { mode: 0o640 },
    );
  writeFileSync(
    join(resultFiles.root, id, "result.json"),
    JSON.stringify({
      executionId: id,
      commandId: command.id,
      run: result(command, id),
      ...(candidate ? { candidateSha: head } : {}),
      ...(command.type === "review" ? { reviewText: "[]" } : {}),
    }),
    { mode: 0o640 },
  );
  for (const file of candidate ? ["result.json", "candidate.bundle"] : ["result.json"])
    chmodSync(join(resultFiles.root, id, file), 0o640);
  finished.add(id);
}
try {
  const started = await saveAndStartWork(paws.store, {
    actor: { workspaceId: workspace, userId: starter },
    idempotencyKey: "no-linear-pull-request",
    title: "Sort widgets by colour",
    brief: "Sort the widget list by colour.",
    repository: "acme/widgets",
    mode: "code",
  });
  assert(started.ok, JSON.stringify(started));
  const itemId = started.item.id;
  assert.equal(started.item.sessionKey, null, "the work has no Linear session");
  // The scheduler's pass that admits queued work, as its recurring job runs it.
  await orchestrator.reconcileExecution();
  await until("implementer running on the starter's runner", () => !!activeCommand("run"));
  finish(activeCommand("run")!);
  await until("reviewer running", () => !!activeCommand("review"));
  finish(activeCommand("review")!);
  await until("one pull request opened", () => github.opened.length === 1);
  const item = await getWorkItem(paws.store, itemId);
  assert.equal(item?.acceptedHead, head);
  assert.equal(item?.sessionKey, null);
  const placed = await paws.store.run((q) =>
    q.all(
      q.orm
        .select({ runnerId: q.t.runnerCommand.runnerId, kind: q.t.runnerCommand.kind })
        .from(q.t.runnerCommand)
        .where(isNotNull(q.t.runnerCommand.runId)),
    ),
  );
  assert(placed.length > 0);
  assert(
    placed.every((row) => row.runnerId === runnerId),
    `every command went to the starter's runner: ${JSON.stringify(placed)}`,
  );
  assert.deepEqual(requests, [], "nothing reached Linear or any other service");
  console.log("no-linear pull request passed");
} finally {
  await paws.stop();
  await runtime.stop();
}
