import { waitFor } from "../wait-for";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  advanceLinearSessionGeneration,
  consumeWorkspaceBootstrap,
  bindAgentAccount,
  createAgentAccount,
  openPawsStore,
  pgSchema,
  putWorkspaceUser,
  recordLinearInstallation,
  recordRunnerCapacity,
  recordRunnerAccountCapability,
} from "../../src/db";
import { openDatabase } from "../../src/runner-journal";
import { initializeRunnerCoordinator, openRunnerCoordinator } from "../../src/runner-coordinator";
import { openRunnerDaemon } from "../../src/runner-daemon";
import { signInRunnerAccount } from "../runner-account-home";
import { readRunnerJob } from "../../src/runner-execution";
import { openRunnerHealthRuntime } from "../../src/runner-health-runtime";
import { executeRunnerCommand } from "../../src/runner-worker";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../../src/workspace";
import { copyMigratedPglite } from "../pglite";
import { isNotNull } from "drizzle-orm";

const mode = process.argv[2]!;
const root = process.argv[3]!;
const server = join(root, "server");
const pgliteDir = join(server, "pglite");
const tls = () => ({
  key: readFileSync(join(server, "server.key"), "utf8"),
  cert: readFileSync(join(server, "server.pem"), "utf8"),
});
type Fixture = {
  browserPort: number;
  runnerPort: number;
  commandIds: string[];
  helpers?: boolean;
  account?: { accountId: string; bindingId: string };
  runnerId?: string;
};
const configuration = () => JSON.parse(readFileSync(join(root, "fixture.json"), "utf8")) as Fixture;
function daemonOptions(config: Fixture) {
  return {
    root: join(root, "daemon"),
    controlPlaneUrl: `https://127.0.0.1:${config.browserPort}`,
    runnerApiUrl: `https://127.0.0.1:${config.runnerPort}`,
    serverCa: readFileSync(join(root, "server.pem"), "utf8"),
    allowedRepositories: [],
  };
}
if (mode === "prepare") {
  mkdirSync(server, { recursive: true, mode: 0o700 });
  await initializeRunnerCoordinator(join(server, "identity"));
  const generated = Bun.spawnSync(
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
  assert.equal(generated.exitCode, 0, generated.stderr.toString());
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
    commandIds: [],
  };
  const daemon = openRunnerDaemon(daemonOptions(config));
  try {
    const pending = await coordinator.control.createEnrollment(principal, {
      name: "Durable health runner",
    });

    const paired = await daemon.enroll("Durable health runner", pending.token);
    if (paired.phase !== "paired") throw new Error("Runner enrollment failed");
    await coordinator.control.setStatus(principal, paired.runnerId, "active");
    assert(paired.phase === "paired");
    if (process.argv[4] === "helpers") {
      config.helpers = true;
      const { runnerId } = paired;
      const { id: accountId } = await createAgentAccount(db, {
        workspaceId: workspace.id,
        ownerUserId: userId,
        agent: "claude",
        label: "Fixture",
        now,
      });
      const { id: bindingId } = await bindAgentAccount(db, {
        ...principal,
        runnerId,
        accountId,
        now,
      });
      config.account = { accountId, bindingId };
      const bindings = [{ bindingId, agent: "claude" as const }];
      await recordRunnerAccountCapability(db, runnerId, { protocol: 1, bindings }, now);
      await recordRunnerCapacity(db, paired.runnerId, 1, 1, 1);
      config.runnerId = paired.runnerId;
      await recordLinearInstallation(db, {
        organizationId: "org",
        oauthClientId: "app",
        appUserId: "app-user",
        sessionId: "session",
        teamId: "team",
        observedAtMs: Date.now(),
      });
      config.commandIds.push(
        (
          await coordinator.helpers.dispatch({
            runnerId: paired.runnerId,
            sessionId: "session",
            purpose: "conversation",
            account: config.account,
            conversation: { itemId: "item", runId: "run", resumeSessionId: "resume" },
            profile: { agent: "claude", model: "fixture-model" },
            prompt: "Classify the fixture request",
          })
        ).command.id,
      );
    } else {
      config.commandIds.push(
        (
          await coordinator.health.request(principal, paired.runnerId, {
            type: "probe",
            profile: { agent: "claude", model: "fixture-model" },
          })
        ).commandId,
      );
      config.commandIds.push(
        (
          await coordinator.health.request(principal, paired.runnerId, {
            type: "login_check",
            agent: "claude",
          })
        ).commandId,
      );
      config.commandIds.push(
        (
          await coordinator.health.request(principal, paired.runnerId, {
            type: "probe",
            profile: { agent: "claude", model: "hold" },
          })
        ).commandId,
      );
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
  const coordinator = await openRunnerCoordinator({
    eventKey: Buffer.alloc(32, 7),
    db,
    root: join(server, "identity"),
    tls: tls(),
    hostname: "127.0.0.1",
    port: config.runnerPort,
    onError: () => process.exit(2),
  });
  let nextHelper: string | undefined;
  let fenced = false;
  let resumed = false;
  const advance = setInterval(async () => {
    if (nextHelper && existsSync(join(server, "fence")) && !fenced) {
      await advanceLinearSessionGeneration(db, "session");
      fenced = true;
      writeFileSync(join(server, "fenced"), "fenced");
    }
    if (nextHelper && fenced && existsSync(join(server, "resume")) && !resumed) {
      await coordinator.helpers.finish(nextHelper);
      await coordinator.helpers.dispatch({
        runnerId: config.runnerId!,
        sessionId: "session",
        purpose: "conversation",
        account: config.account,
        conversation: { itemId: "item", runId: "run", resumeSessionId: "resume" },
        profile: { agent: "claude", model: "hold" },
        prompt: "Select the current repository",
      });
      resumed = true;
    }
    if (
      !config.helpers ||
      !existsSync(join(server, "advance")) ||
      nextHelper ||
      !(await coordinator.helpers.result(config.commandIds[0]!))
    )
      return;
    await coordinator.helpers.finish(config.commandIds[0]!);
    writeFileSync(join(server, "helper-ended"), "ended");
    nextHelper = (
      await coordinator.helpers.dispatch({
        runnerId: config.runnerId!,
        sessionId: "session",
        purpose: "conversation",
        account: config.account,
        conversation: { itemId: "item", runId: "run", resumeSessionId: "resume" },
        profile: { agent: "claude", model: "hold" },
        prompt: "Select the fixture repository",
      })
    ).command.id;
  }, 20);
  process.once(
    "SIGTERM",
    () =>
      void coordinator
        .stop()
        .then(async () => {
          clearInterval(advance);
          const { runnerHelper, runnerHealthResult } = pgSchema;
          const helpers = await db.orm
            .select({ result: runnerHelper.result })
            .from(runnerHelper)
            .where(isNotNull(runnerHelper.result));
          const health = (await db.orm.select().from(runnerHealthResult)).sort(
            (a, b) =>
              config.commandIds.indexOf(a.commandId) - config.commandIds.indexOf(b.commandId),
          );
          writeFileSync(
            join(server, "facts.json"),
            JSON.stringify({
              helperResults: helpers.map((row) => row.result),
              healthResults: health.map((row) => JSON.parse(row.resultJson)),
            }),
          );
          return close();
        })
        .then(() => process.exit(0)),
  );
  writeFileSync(join(server, "ready"), "ready");
} else if (mode === "worker") {
  const id = process.argv[4]!;
  const job = readRunnerJob({ root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 }, id);
  assert.throws(() => readFileSync(join(root, "daemon", "identity", "state.json")));
  if (
    (job.command.type === "probe" || job.command.type === "helper") &&
    job.command.profile.model === "hold"
  ) {
    writeFileSync(join(root, "agent", "held"), String(process.pid));
    await new Promise(() => {});
  }
  if (job.command.type === "helper") {
    mkdirSync(join(root, "agent", "work", "run"), { recursive: true });
    signInRunnerAccount(join(root, "agent"), "claude", job.command.account);
  }
  const script = join(root, "agent", `${id}-script.json`);
  const agentLog = join(root, "agent", `${id}-agent.json`);
  writeFileSync(
    script,
    JSON.stringify({
      model: "fixture-model",
      loadSession: true,
      steps:
        job.command.type === "helper"
          ? [
              {
                type: "fs_write",
                path: join(root, "agent", "forbidden-helper-write"),
                content: "denied",
              },
              {
                type: "update",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "fixture helper response" },
                },
              },
              { type: "end" },
            ]
          : [{ type: "hang" }],
    }),
  );
  const result = await executeRunnerCommand({
    job,
    outputDirectory: join(root, "results", id),
    workRoot: join(root, "agent", "work"),
    home: join(root, "agent"),
    resultsGid: 1003,
    launch: {
      command: process.execPath,
      args: ["--no-env-file", "/proof/fake-agent.js", agentLog, script],
      env: { PATH: "/usr/bin:/bin" },
    },
    loginCommand: async (command, args, env) => {
      assert.equal(command, "claude");
      assert.deepEqual(args, ["auth", "status"]);
      assert.equal(env.HOME, join(root, "agent"));
      return {
        exitCode: 1,
        stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }),
        stderr: "",
      };
    },
  });
  assert.equal(result.run.errorMessage, undefined, JSON.stringify(result.run));
  const calls = JSON.parse(readFileSync(agentLog, "utf8")).methods as string[];
  assert(
    calls.includes("initialize") &&
      calls.includes(job.command.type === "helper" ? "session/load" : "session/new"),
  );
  if (job.command.type === "helper") {
    assert(calls.includes("session/prompt"));
    const recorded = JSON.parse(readFileSync(agentLog, "utf8"));
    assert.equal(recorded.fs[0].ok, false);
    assert(JSON.stringify(recorded.prompts).includes(job.command.prompt));
    assert.equal(result.text, "fixture helper response");
  } else assert(!calls.includes("session/prompt"));
} else {
  assert(mode === "first" || mode === "fence" || mode === "recover" || mode === "recover-receipt");
  const config = configuration();
  const daemon = openRunnerDaemon(daemonOptions(config));
  if (mode === "recover-receipt") {
    await daemon.pollCommands();
    const receipts = openDatabase(join(root, "daemon", "commands.db"));
    assert.equal(
      receipts
        .query<{ acknowledged: number }, []>("SELECT acknowledged FROM pending_command")
        .get()!.acknowledged,
      2,
    );
    receipts.close();
  }
  const errors: string[] = [];
  const health = await openRunnerHealthRuntime({
    root: join(root, "health"),
    conversations: () => 1,
    daemon:
      config.helpers && mode === "first"
        ? {
            ...daemon,
            async postHelperResult(result) {
              const receipt = await daemon.postHelperResult(result);
              const journal = openDatabase(join(root, "health", "health.db"));
              const saved = journal
                .query<{ result: string }, [string]>(
                  "SELECT result FROM health_execution WHERE command_id=? AND phase='publishing'",
                )
                .get(result.commandId);
              journal.close();
              assert.deepEqual(JSON.parse(saved!.result), result);
              writeFileSync(join(root, "health", "receipt-ready.json"), JSON.stringify(receipt));
              await new Promise(() => {});
              return receipt;
            },
          }
        : daemon,
    spool: { root: join(root, "spool"), runnerUid: 1001, agentGid: 1002 },
    results: { root: join(root, "results"), agentUid: 1002, resultsGid: 1003 },
    broker: {
      start: () => Promise.reject(new Error("Runner broker is unavailable")),
      stop: () => Promise.reject(new Error("Runner broker is unavailable")),
    },
    onError: (error) => errors.push(error.message),
  });
  const current = () =>
    config.helpers ? (health.status().conversations[0] ?? null) : health.status().active;
  if (mode === "first" || mode === "fence") {
    const deadline = Date.now() + 20_000;
    const ready = () =>
      config.helpers
        ? Boolean(current() && current()?.commandId !== config.commandIds[0])
        : current()?.commandId === config.commandIds[2];
    await waitFor(
      async () => {
        if (!ready()) await health.tick();
        return ready();
      },
      { timeoutMs: deadline - Date.now(), what: "health worker start", observe: () => errors },
    );
    writeFileSync(join(root, "health", "crash-ready.json"), JSON.stringify(current()));
    if (mode === "first") await new Promise(() => {});
    await waitFor(
      async () => {
        if (current()) await health.tick(false);
        return !current();
      },
      {
        timeoutMs: deadline - Date.now(),
        what: "generation fence stops health worker",
        observe: current,
      },
    );
  }
  for (let count = 0; count < 5; count++) await health.tick();
  assert.equal(current(), null);
  await health.stop();
  daemon.close();
  const journal = openDatabase(join(root, "health", "health.db"));
  const phases = journal
    .query<{ phase: string }, []>("SELECT phase FROM health_execution ORDER BY rowid")
    .all()
    .map((row) => row.phase);
  journal.close();
  assert.deepEqual(
    phases,
    config.helpers
      ? mode === "recover-receipt"
        ? ["complete"]
        : mode === "fence"
          ? ["complete", "interrupted"]
          : ["complete", "interrupted", "interrupted"]
      : ["complete", "complete", "interrupted"],
  );
  assert.equal(errors.length, mode === "fence" ? 1 : 0);
  console.log(
    JSON.stringify({
      phases,
      runtimeUid: process.getuid!(),
      interruptedExecutionStopped: true,
      errors,
    }),
  );
}
