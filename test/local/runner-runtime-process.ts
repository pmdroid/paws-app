import { RUNNER_OFFLINE_BUDGET_MS } from "../../src/runner-protocol";
import { encodePolicyChunk } from "../../src/closeout-spec";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  openPawsStore,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../../src/db";
import { openDatabase } from "../../src/runner-journal";
import { createLocalRunnerTranscriptObjects } from "../../src/runner-transcripts";
import { initializeRunnerCoordinator, openRunnerCoordinator } from "../../src/runner-coordinator";
import { RunnerRequestError, openRunnerDaemon } from "../../src/runner-daemon";
import {
  executionAccount,
  markRunnerAccountSignedIn,
  openRunnerAccountHome,
  readRunnerJob,
  readRunnerJobInputs,
  readRunnerResultFile,
  runnerRepositoryBlobsPath,
  runnerRepositoryBundlePath,
} from "../../src/runner-execution";
import { RUNNER_CODE_ADDRESS_ID, readRunnerAnswer } from "../../src/runner-answers";
import { openRunnerRuntime } from "../../src/runner-runtime";
import { executeRunnerCommand } from "../../src/runner-worker";
import type { WorkCommand } from "../../src/runner-journal";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { copyMigratedPglite } from "../pglite";
import { writeRunnerFacts } from "./runner-facts";
import { boundAccountSteps } from "../bound-runner-account";
import { bindFixtureAccounts } from "../pglite-fixtures";
import { repositoryBinding } from "../repository-binding";
import { localRunBundles, publishHandedOver, serveGitHost } from "./paws-git";

const mode = process.argv[2]!;
const root = process.argv[3]!;
const server = join(root, "server");
const pgliteDir = join(server, "pglite");
const inputPath = ".paws-linear-inputs/private [a]*!.bin";
const inputBytes = Buffer.from([0, 255, 40, 20]);
const fullPrompt = "Restored native context 日本語 " + "x".repeat(1_048_576) + " context-tail";
type Fixture = { browserPort: number; runnerPort: number; commands: WorkCommand[]; base: string };
const configuration = () => JSON.parse(readFileSync(join(root, "fixture.json"), "utf8")) as Fixture;
const tls = () => ({
  key: readFileSync(join(server, "server.key"), "utf8"),
  cert: readFileSync(join(server, "server.pem"), "utf8"),
});
const daemonOptions = (config: Fixture) => ({
  root: join(root, "daemon"),
  controlPlaneUrl: `https://127.0.0.1:${config.browserPort}`,
  runnerApiUrl: `https://127.0.0.1:${config.runnerPort}`,
  serverCa: readFileSync(join(root, "server.pem"), "utf8"),
  allowedRepositories: ["fixture/repository"],
  accountBindings: () =>
    config.commands
      .slice(0, 1)
      .flatMap((command) => executionAccount(command) ?? [])
      .map(({ account, agent }) => ({ bindingId: account.bindingId, agent })),
});
function git(args: string[], cwd = root) {
  const child = Bun.spawnSync(["/usr/bin/git", "-c", "safe.directory=*", ...args], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  assert.equal(child.exitCode, 0, child.stderr.toString());
  return child.stdout.toString().trim();
}
const transcripts = {
  objects: createLocalRunnerTranscriptObjects(join(server, "objects")),
  key: Buffer.alloc(32, 7),
};
const noTokens = {
  github: {
    async mintInstallationToken(): Promise<never> {
      throw new Error("A runner gets no repository token");
    },
  },
  installationForRepository: async () => null,
};
if (mode === "prepare") {
  mkdirSync(server, { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "origin"), { mode: 0o700 });
  git(["init", "-b", "main", "origin"]);
  writeFileSync(join(root, "origin", "base.txt"), "assigned base\n");
  git(["add", "."], join(root, "origin"));
  git(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Assigned base",
    ],
    join(root, "origin"),
  );
  const base = git(["rev-parse", "HEAD"], join(root, "origin"));
  mkdirSync(join(root, "host"), { mode: 0o700 });
  git(["clone", "--bare", "origin", "host/origin.git"]);
  for (const allowed of ["allowFilter", "allowAnySHA1InWant"])
    git(["--git-dir", "host/origin.git", "config", `uploadpack.${allowed}`, "true"]);
  await initializeRunnerCoordinator(join(server, "identity"));
  const certificate = Bun.spawnSync(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      join(server, "server.key"),
      "-out",
      join(server, "server.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { env: { PATH: "/usr/bin:/bin", HOME: root }, stdout: "ignore", stderr: "pipe" },
  );
  assert.equal(certificate.exitCode, 0, certificate.stderr.toString());
  chmodSync(join(server, "server.key"), 0o600);
  writeFileSync(join(root, "server.pem"), tls().cert);
  await copyMigratedPglite(pgliteDir);
  const { store: db, close } = await openPawsStore({ url: null, pgliteDir });
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    db,
    root: join(server, "identity"),
    tls: tls(),
    hostname: "127.0.0.1",
    port: 0,
    repositoryAccess: noTokens,
    transcripts,
    onError: () => {},
  });
  const browser = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: tls(),
    fetch: (request) => coordinator.hostEnrollment(request),
  });
  const config: Fixture = {
    browserPort: browser.port!,
    runnerPort: coordinator.port,
    commands: [],
    base,
  };
  const daemon = openRunnerDaemon(daemonOptions(config));
  try {
    const pending = await coordinator.control.createEnrollment(principal, {
      name: "Run and review runner",
    });

    const paired = await daemon.enroll("Run and review runner", pending.token);
    if (paired.phase !== "paired") throw new Error("Runner enrollment failed");
    await coordinator.control.setStatus(principal, paired.runnerId, "active");
    assert(paired.phase === "paired");
    await db.run((q) =>
      q.exec(
        q.orm.insert(q.t.workspaceRepository).values({
          workspaceId: workspace.id,
          repository: "fixture/repository",
          teamId: "team",
        }),
      ),
    );
    const { runnerId } = paired;
    await db.run(function* (q) {
      yield* q.exec(q.orm.insert(q.t.runnerCapacity).values({ runnerId, capacity: 4 }));
      yield* q.exec(q.orm.insert(q.t.runnerAgentPolicy).values({ runnerId, agent: "claude" }));
    });
    await bindFixtureAccounts(db);
    const { accountId, bindingId } = await db.run((q) => boundAccountSteps(q, paired.runnerId));
    for (const [index, type] of ["run", "review", "run", "run"].entries()) {
      const session = `session-${index}`;
      const item = await insertQueuedItem(db, { id: `item-${index}`, now, sessionKey: session });
      const { run } = await beginImplementRun(db, item.id, now);
      await recordLinearInstallation(db, {
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        sessionId: session,
        teamId: "team",
        observedAtMs: now,
      });
      await bindLinearSessionTask(db, session, item.delegationId, { actorId: "owner" });
      const repository = { id: "fixture/repository", baseSha: base };
      await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
      const command: Extract<WorkCommand, { type: "run" | "review" }> = {
        type: type as "run" | "review",
        id: workspaceId(),
        runnerId: paired.runnerId,
        workspaceId: workspace.id,
        issuedAt: now,
        expiresAt: now + 300_000,
        runId: run.id,
        itemId: item.id,
        generation: 1,
        repository,
        account: { accountId, bindingId },
        profile: { agent: "claude", model: index < 2 ? "fixture-model" : "hold" },
        prompt: "Execute the assigned fixture",
      };
      if (index < 2) {
        command.inputFiles = await coordinator.inputs.stage(command.id, [
          { path: inputPath, mimeType: "application/octet-stream", bytes: inputBytes },
        ]);
        command.promptContext = await coordinator.inputs.stagePrompt(command.id, fullPrompt);
      }
      await coordinator.work.assign(command);
      config.commands.push(command);
    }
    writeFileSync(join(root, "fixture.json"), JSON.stringify(config));
  } finally {
    daemon.close();
    await browser.stop(true);
    await coordinator.stop();
    await close();
  }
} else if (mode === "coordinator") {
  const config = configuration();
  const { store: db, close } = await openPawsStore({ url: null, pgliteDir });
  const host = serveGitHost(join(root, "host"), server);
  const coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    db,
    root: join(server, "identity"),
    tls: tls(),
    hostname: "127.0.0.1",
    port: config.runnerPort,
    repositoryAccess: { ...noTokens, host: host.access },
    runBundles: localRunBundles(join(server, "bundles")),
    transcripts,
    onError: () => process.exit(2),
  });
  const answered = new Map<string, number>();
  const opened: unknown[] = [];
  let answering = false;
  const timer = setInterval(async () => {
    if (answering) return;
    answering = true;
    for (const command of config.commands.slice(0, 2)) {
      const after = answered.get(command.id) ?? 0;
      for (const { sequence, event } of await coordinator.results.events(command.runId, 1, after)) {
        answered.set(command.id, sequence);
        opened.push(event);
        if (
          event.type !== "question" &&
          event.type !== "artifact" &&
          event.type !== "closeout_policy"
        )
          continue;
        if (event.type === "artifact") {
          assert.equal(
            Buffer.from(
              await (
                await coordinator.artifacts.snapshot(command.runId, 1, event.artifact)
              ).bytes.arrayBuffer(),
            ).toString(),
            "assigned base\n",
          );
        }
        await coordinator.results.answer({
          runId: command.runId,
          generation: 1,
          sequence,
          answer:
            event.type === "question"
              ? "Yes"
              : event.type === "closeout_policy"
                ? encodePolicyChunk({ ok: true, absent: true }, event.offset ?? 0, event.hash)
                : JSON.stringify({ url: `https://linear.app/artifact/${event.artifact.id}` }),
        });
      }
    }
    answering = false;
  }, 20);
  let publishing: Promise<void> | undefined;
  const publisher = setInterval(() => {
    publishing ??= publishHandedOver(db, coordinator, host.access).finally(() => {
      publishing = undefined;
    });
  }, 20);
  process.once(
    "SIGTERM",
    () =>
      void coordinator
        .stop()
        .then(async () => {
          clearInterval(timer);
          clearInterval(publisher);
          await publishing;
          await host.stop();
          await writeRunnerFacts(
            db,
            join(server, "facts.json"),
            config.commands.map((command) => command.id),
          );
          writeFileSync(join(server, "events.json"), JSON.stringify(opened));
          const { transcripts: sealed } = JSON.parse(
            readFileSync(join(server, "facts.json"), "utf8"),
          ) as { transcripts: [string, number][] };
          for (const command of config.commands)
            for (const [executionId] of sealed) {
              const bytes = await coordinator.transcripts
                ?.download(command.runId, 1, executionId)
                .catch(() => null);
              if (bytes) writeFileSync(join(server, `${executionId}.jsonl`), bytes);
            }
          return close();
        })
        .then(() => process.exit(0)),
  );
  writeFileSync(join(server, "ready"), "ready");
} else if (mode === "reader") {
  const cases = JSON.parse(readFileSync(join(root, "reader-cases.json"), "utf8")) as {
    executionId: string;
    valid: `artifact-${string}.bytes`;
    rejected: `artifact-${string}.bytes`[];
  };
  const options = { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 };
  assert.equal(
    readRunnerResultFile(options, cases.executionId, cases.valid).toString(),
    "assigned base\n",
  );
  for (const name of cases.rejected)
    assert.throws(() => readRunnerResultFile(options, cases.executionId, name));
  console.log(JSON.stringify({ artifactReaderRejections: cases.rejected.length }));
} else if (mode === "worker") {
  const id = process.argv[4]!;
  const spool = { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 };
  const job = readRunnerJob(spool, id);
  assert(job.command.type === "run" || job.command.type === "review");
  assert.throws(() => readFileSync(join(root, "daemon", "identity", "state.json")));
  if (job.command.profile.model === "hold") {
    writeFileSync(join(root, "results", id, "held"), String(process.pid));
    await new Promise(() => {});
  }
  const script = join(root, "agent", `${id}-script.json`);
  const agentLog = join(root, "agent", `${id}-agent.json`);
  const steps = [
    { type: "fs_write", path: "implemented.txt", content: "candidate\n" },
    { type: "ask_team", question: "Include archived rows?", options: ["Yes", "No"] },
    { type: "publish_artifact", path: "base.txt", displayName: "Evidence" },
    {
      type: "update",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "[]" } },
    },
    ...(job.command.type === "run"
      ? Array.from({ length: 350 }, (_, index) => ({
          type: "update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "x".repeat(30_000) + `raw-tail-${index}` },
          },
        }))
      : []),
    { type: "end" },
  ];
  writeFileSync(
    script,
    JSON.stringify({
      model: "fixture-model",
      steps,
      promptCapabilities: { embeddedContext: true },
    }),
  );
  const inputOptions = { inputs: readRunnerJobInputs(spool, id) };
  assert.deepEqual(Buffer.from(inputOptions.inputs.inputFiles[0]!.bytes), inputBytes);
  assert.equal(inputOptions.inputs.prompt, fullPrompt);
  const { account, agent } = executionAccount(job.command)!;
  const home = openRunnerAccountHome(join(root, "agent"), account, agent, { signIn: true });
  markRunnerAccountSignedIn(home, account, agent);
  const result = await executeRunnerCommand({
    ...inputOptions,
    job,
    repositoryBundle: runnerRepositoryBundlePath(spool, id),
    repositoryBlobs: runnerRepositoryBlobsPath(spool, id),
    codeAddress: () => readRunnerAnswer(spool, id, RUNNER_CODE_ADDRESS_ID)?.answer,
    outputDirectory: join(root, "results", id),
    workRoot: join(root, "agent", "work"),
    home: join(root, "agent"),
    resultsGid: 1003,
    launch: {
      command: process.execPath,
      args: ["--no-env-file", "/proof/fake-agent.js", agentLog, script],
      env: { PATH: "/usr/bin:/bin" },
    },
    async answer(requestId, signal) {
      while (true) {
        signal.throwIfAborted();
        const answer = readRunnerAnswer(spool, id, requestId);
        if (answer) return { answer: answer.answer };
        await Bun.sleep(20);
      }
    },
  });
  assert.equal(result.run.errorMessage, undefined, JSON.stringify(result));
  const calls = JSON.parse(readFileSync(agentLog, "utf8"));
  assert(calls.prompts[0][0].text === fullPrompt, "Exact restored native prompt");
  const resource = calls.prompts[0].find(
    (block: { type: string }) => block.type === "resource",
  ).resource;
  assert.deepEqual(Buffer.from(resource.blob, "base64"), inputBytes);
  if (result.candidateSha) {
    const acquired = join(root, "agent", "work", id);
    const absent = Bun.spawnSync([
      "/usr/bin/git",
      "-C",
      acquired,
      "cat-file",
      "-e",
      `${result.candidateSha}:${inputPath}`,
    ]);
    assert.notEqual(absent.exitCode, 0);
  }
  assert.equal(calls.artifact.ok, true);
  assert.equal(calls.askTeam.text, "Yes");
  if (job.command.type === "review") {
    assert.equal(calls.fs[0].ok, false);
    assert.equal(result.reviewText, "[]");
    assert.equal(result.candidateSha, undefined);
  }
} else {
  assert(mode === "first" || mode === "recover");
  const config = configuration();
  const daemon = openRunnerDaemon(daemonOptions(config));
  let offset = 0;
  let outage = false;
  let release: (() => void) | undefined;
  const disconnected = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lost = { event: false, artifact: false, result: false, chunk: false, seal: false };
  const failureCase = readFileSync(join(root, "failure-case"), "utf8");
  const failed = { grant: false, read: false, "hand-over": false };
  const sealed = new Set<string>();
  const runtime = await openRunnerRuntime({
    root: join(root, "runtime"),
    daemon: {
      ...daemon,
      async issueRunGrant(...input) {
        const value = await daemon.issueRunGrant(...input);
        if (["all", "grant"].includes(failureCase) && !failed.grant) {
          failed.grant = true;
          console.error("Injected real grant receipt loss");
          throw new RunnerRequestError(503);
        }
        return value;
      },
      gitRelay: {
        async open(target) {
          if (["all", "read"].includes(failureCase) && !failed.read) {
            failed.read = true;
            console.error("Injected lost relay");
            throw new RunnerRequestError(503);
          }
          const relay = await daemon.gitRelay.open(target);
          assert.match(relay.url, /^http:\/\/paws:[\w-]{43}@127\.0\.0\.1:\d+\/git$/);
          return relay;
        },
      },
      async finishBundle(...input) {
        const value = await daemon.finishBundle(...input);
        if (["all", "hand-over"].includes(failureCase) && !failed["hand-over"]) {
          failed["hand-over"] = true;
          console.error("Injected real hand-over receipt loss");
          throw new RunnerRequestError(503);
        }
        return value;
      },
      async sendEvent(input, token) {
        if (failureCase === "permanent" && input.runId === config.commands[0]!.runId) {
          throw new RunnerRequestError(404);
        }
        const receipt = await daemon.sendEvent(input, token);
        if (!lost.event) {
          lost.event = true;
          throw new Error("Fixture lost event receipt");
        }
        return receipt;
      },
      async uploadArtifact(runId, chunk, token) {
        const receipt = await daemon.uploadArtifact(runId, chunk, token);
        if (!lost.artifact) {
          lost.artifact = true;
          throw new Error("Fixture lost artifact receipt");
        }
        return receipt;
      },
      async uploadTranscript(runId, chunk, token) {
        const receipt = await daemon.uploadTranscript(runId, chunk, token);
        if (!lost.chunk) {
          lost.chunk = true;
          throw new RunnerRequestError(503);
        }
        return receipt;
      },
      async finishTranscript(runId, finish, token) {
        const receipt = await daemon.finishTranscript(runId, finish, token);
        sealed.add(runId);
        if (!lost.seal) {
          lost.seal = true;
          throw new RunnerRequestError(503);
        }
        return receipt;
      },
      async postResult(runId, generation, result, token) {
        assert(sealed.has(runId), "Terminal result preceded sealed transcript");
        const receipt = await daemon.postResult(runId, generation, result, token);
        if (!lost.result) {
          lost.result = true;
          throw new Error("Fixture lost result receipt");
        }
        return receipt;
      },
      async heartbeat() {
        if (outage) {
          await disconnected;
          throw new Error("Fixture outage");
        }
        return daemon.heartbeat();
      },
    },
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    repositoryRoot: join(root, "repositories"),
    home: join(root, "daemon"),
    broker: {
      start: (executionId) => askBroker({ operation: "start", executionId }),
      stop: async (executionId) => void (await askBroker({ operation: "stop", executionId })),
    },
    monotonic: () => performance.now() + offset,
    onError: (error) => console.error(error.message),
  });
  if (mode === "first") {
    const deadline = Date.now() + 80_000;
    while (runtime.status().active?.commandId !== config.commands[2]!.id) {
      assert(Date.now() < deadline, JSON.stringify(runtime.status()));
      await runtime.tick();
      await Bun.sleep(20);
    }
    while (!readable(join(root, "results", runtime.status().active!.executionId, "held")))
      await Bun.sleep(20);
    assert.deepEqual(lost, { event: true, artifact: true, result: true, chunk: true, seal: true });
    outage = true;
    // Why: A runner keeps its work through a short outage; only the offline budget ends it.
    offset = 2 * RUNNER_OFFLINE_BUDGET_MS;
    const hung = runtime.tick();
    const lapsed = runtime.status().active!;
    while (["running", "cleaning"].includes(runtime.status().active?.phase ?? "interrupted")) {
      assert(Date.now() < deadline, "The lapsed worker still runs during the outage");
      await Bun.sleep(20);
    }
    writeFileSync(
      join(root, "runtime", "lease-expired.json"),
      JSON.stringify(runtime.status().active ?? { ...lapsed, phase: "interrupted" }),
    );
    release!();
    outage = false;
    await hung;
    while (runtime.status().active?.commandId !== config.commands[3]!.id) {
      assert(Date.now() < deadline);
      await runtime.tick();
      await Bun.sleep(20);
    }
    while (!readable(join(root, "results", runtime.status().active!.executionId, "held")))
      await Bun.sleep(20);
    writeFileSync(
      join(root, "runtime", "crash-ready.json"),
      JSON.stringify(runtime.status().active),
    );
    await new Promise(() => {});
  }
  for (let count = 0; count < 5; count++) await runtime.tick();
  assert.equal(runtime.status().active, null);
  await runtime.stop();
  daemon.close();
  const journal = openDatabase(join(root, "runtime", "executions.db"));
  const phases = journal
    .query<{ phase: string }, []>("SELECT phase FROM execution ORDER BY rowid")
    .all()
    .map((row) => row.phase);
  journal.close();
  assert.deepEqual(phases, [
    failureCase === "permanent" ? "interrupted" : "complete",
    "complete",
    "interrupted",
    "interrupted",
  ]);
  console.log(JSON.stringify({ phases, recovered: true }));
}
async function askBroker(request: { operation: "start" | "stop"; executionId: string }) {
  const socket = connect(join(root, "broker.sock"));
  socket.end(JSON.stringify(request) + "\n");
  const answer = JSON.parse(await text(socket)) as { ok: boolean; alreadyAdmitted?: boolean };
  assert(answer.ok, `Fixture broker refused to ${request.operation}`);
  return { alreadyAdmitted: answer.alreadyAdmitted ?? false };
}
function readable(path: string) {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
