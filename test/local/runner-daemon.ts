import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../src/runner-journal";
import { readSecretFile } from "../../src/credentials";
import { openRunnerDaemon } from "../../src/runner-daemon";
import {
  RunnerEventSchema,
  RunnerResultSchema,
  runnerCommandEnvelope,
  type RunnerCommand,
  type RunnerCommandEnvelope,
} from "../../src/runner-protocol";
import { workspaceTokenHash } from "../../src/workspace";
import { runnerToken, serveRunners } from "../runner-address";
import { z } from "zod";

export async function probeRunnerDaemon(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
): Promise<void> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const server = await serverIdentity(join(root, "server"));
  const untrusted = await serverIdentity(join(root, "untrusted"));
  const active = new Set<string>();
  const requests: string[] = [];
  const enrollmentBodies: Record<string, unknown>[] = [];
  const acknowledgments: string[] = [];
  const workRequests: { path: string; body: unknown; bearer: boolean }[] = [];
  const heartbeatBodies: unknown[] = [];
  const runGrant = randomBytes(32).toString("base64url");
  const repositoryToken = `ghs_${randomBytes(32).toString("base64url")}`;
  const generations = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
  let heartbeatResponse: unknown = { leases: [], fenced: [] };
  let grantResponse: unknown = { token: runGrant, expiresAt: Date.now() + 60_000 };
  let eventResponse: unknown;
  let answersResponse: unknown;
  let resultResponse: unknown;
  let resultFenced = false;
  const results = new Set<string>();
  let deliveredEvents = 0;
  let joined: Record<string, unknown> = {};
  let commands: RunnerCommandEnvelope[] = [];
  let runnerId = "runner-local";
  const workspaceId = "workspace-local";
  const held = new Map<string, { entered: () => void; wait: Promise<void> }>();
  let tokens = 0;
  const address = await serveRunners({
    tls: server,
    authorize: async (tokenHash) => (active.has(tokenHash) ? { id: runnerId } : null),
    async enroll(request) {
      const body = (await request.json()) as Record<string, unknown>;
      enrollmentBodies.push(body);
      if (body.token !== "t".repeat(43)) return Response.json({}, { status: 400 });
      const token = runnerToken("abcdefghijklmnop"[tokens++]);
      active.add(workspaceTokenHash(token));
      return Response.json({
        status: "approved",
        runnerId,
        workspaceId,
        runnerToken: token,
        ...joined,
      });
    },
    async route(request) {
      requests.push(new URL(request.url).pathname);
      const path = new URL(request.url).pathname;
      async function deliver(value: unknown) {
        const gate = held.get(path);
        gate?.entered();
        await gate?.wait;
        return Response.json(value);
      }
      if (path === "/v1/commands") return deliver({ commands });
      if (path === "/v1/heartbeat") {
        const body = await request.json();
        heartbeatBodies.push(body);
        if (
          /"waiting"|"runtimes"|"agents"|"repositories"|"accounts"|"conversationConcurrency"/.test(
            JSON.stringify(body),
          )
        )
          return Response.json({}, { status: 403 });
        return deliver(heartbeatResponse);
      }
      if (path === "/v1/runs/run-one/grant") {
        assert.equal(request.headers.get("authorization"), null);
        const body = z
          .strictObject({ commandId: z.literal("command-one"), generation: generations })
          .parse(await request.json());
        assert.equal(body.generation, 1);
        workRequests.push({ path, body, bearer: false });
        return deliver(grantResponse);
      }
      if (path === "/v1/events") {
        assert.equal(request.headers.get("authorization"), `Bearer ${runGrant}`);
        assert.equal(request.headers.get("content-type"), "application/json");
        const body = z
          .strictObject({
            runId: z.literal("run-one"),
            generation: generations,
            sequence: generations,
            event: RunnerEventSchema,
          })
          .parse(await request.json());
        assert.equal(body.generation, 1);
        assert.equal(body.sequence, 1);
        workRequests.push({ path, body, bearer: true });
        deliveredEvents++;
        return deliver(eventResponse ?? { duplicate: deliveredEvents > 1 });
      }
      if (path === "/v1/runs/run-one/result") {
        assert.equal(request.headers.get("authorization"), `Bearer ${runGrant}`);
        const body = z
          .strictObject({ generation: generations, result: RunnerResultSchema })
          .parse(await request.json());
        assert.equal(body.generation, 1);
        assert.equal(body.result.commandId, "command-one");
        if (resultFenced)
          return Response.json({ error: repositoryToken, code: "fenced" }, { status: 409 });
        const payload = JSON.stringify(body);
        const duplicate = results.has(payload);
        results.add(payload);
        workRequests.push({ path, body, bearer: true });
        return Response.json(resultResponse ?? { duplicate });
      }
      if (path === "/v1/runs/run-one/answers") {
        assert.equal(request.headers.get("authorization"), `Bearer ${runGrant}`);
        const body = z
          .strictObject({
            generation: generations,
            after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          })
          .parse(await request.json());
        assert.equal(body.generation, 1);
        workRequests.push({ path, body, bearer: true });
        return Response.json(
          answersResponse ?? {
            answers: [
              { sequence: 2, answer: "Include archived rows." },
              { sequence: 5, answer: "Keep existing columns." },
            ].filter((answer) => answer.sequence > body.after),
          },
        );
      }
      if (path.endsWith("/ack")) {
        acknowledgments.push(path.split("/")[3]!);
        return deliver({ ok: true });
      }
      throw new Error(`Unexpected runner request ${path}`);
    },
  });
  const daemonRoot = join(root, "daemon");
  const config = {
    root: daemonRoot,
    controlPlaneUrl: address.origin,
    serverCa: server.cert,
  };
  const configPath = join(root, "config.json");
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const pids: number[] = [];
  async function child(action: string, extra: string[] = [], path = configPath, succeeds = true) {
    const process = Bun.spawn(
      [
        Bun.which("bun")!,
        "--no-env-file",
        new URL("../fixtures/runner-daemon-child.ts", import.meta.url).pathname,
        path,
        action,
        ...extra,
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: root,
          TMPDIR: root,
          KYOTOAGENT_ROOT: join(root, "kyoto"),
          PAWS_HOME: join(root, "paws"),
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const timer = setTimeout(() => process.kill("SIGKILL"), 20_000);
    try {
      const [exit, stdout, stderr] = await Promise.all([
        process.exited,
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);
      assert.equal(exit, succeeds ? 0 : 1, stdout + stderr);
      assert(!stdout.includes(runGrant));
      assert(!stderr.includes(runGrant));
      assert(!stdout.includes(repositoryToken));
      assert(!stderr.includes(repositoryToken));
      const output = JSON.parse(stdout);
      pids.push(output.pid);
      return output;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const statePath = join(daemonRoot, "identity", "state.json");
    const malformedAnswers = [
      { runnerToken: undefined },
      { runnerToken: "short" },
      { runnerId: "../other" },
      { status: "pending" },
      { unexpected: true },
    ];
    for (const malformed of malformedAnswers) {
      joined = malformed;
      await child("enroll", [], configPath, false);
    }
    joined = {};
    const identity = (await child("enroll")).result;
    assert.equal(identity.runnerId, runnerId);
    assert.equal(identity.workspaceId, workspaceId);
    const tokenPath = join(daemonRoot, "token");
    const firstToken = readSecretFile(tokenPath)!;
    assert.equal(firstToken, runnerToken("f"));
    for (const path of [tokenPath, statePath]) {
      assert(!readFileSync(path, "utf8").includes(firstToken));
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    assert.equal(statSync(daemonRoot).mode & 0o777, 0o700);
    assert(!existsSync(join(daemonRoot, "identity", "runner-key.pem")));
    observe(
      "runner joins through verified HTTPS and keeps its token across subprocess restarts",
      true,
      { runnerId, workspaceId, processIds: [...pids], tokenMode: "0600", rootMode: "0700" },
    );
    const command: RunnerCommand = {
      id: "command-one",
      type: "run",
      runnerId,
      workspaceId,
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
      runId: "run-one",
      itemId: "item-one",
      generation: 1,
      repository: { id: "local/fixture", baseSha: "a".repeat(40) },
      profile: { agent: "claude", model: null },
      prompt: "Preserve rows.",
    };
    const wrapped = (value: RunnerCommand) =>
      runnerCommandEnvelope({
        ...value,
        issuedAt: Date.now() - 1000,
        expiresAt: Date.now() + 60_000,
      });
    commands = [wrapped({ ...command, runnerId: "another-runner" })];
    assert.deepEqual((await child("commands")).result, {
      ids: [],
      rejected: ["identity_mismatch"],
    });
    commands = [wrapped(command)];
    assert.deepEqual((await child("commands")).result, { ids: [command.id], rejected: [] });
    const replay = (await child("commands")).result;
    assert.deepEqual(replay, { ids: [command.id], rejected: ["replayed"] });
    assert.deepEqual((await child("ack", [command.id])).result.ids, []);
    assert.deepEqual(acknowledgments, [command.id]);
    observe(
      "command polling persists one pending job across process restart and acknowledges it",
      true,
      { commandId: command.id, replay, acknowledgments },
    );
    const dbPath = join(daemonRoot, "commands.db");
    let db = openDatabase(dbPath);
    db.run(
      "CREATE TRIGGER reject_pending BEFORE INSERT ON pending_command BEGIN SELECT RAISE(ABORT,'fixture rejection'); END",
    );
    db.close();
    commands = [wrapped({ ...command, id: "command-two" })];
    await child("commands", [], configPath, false);
    db = openDatabase(dbPath);
    assert.equal(
      db
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM command_receipt WHERE id='command-two'",
        )
        .get()!.count,
      0,
    );
    db.run("DROP TRIGGER reject_pending");
    db.close();
    assert.deepEqual((await child("commands")).result.ids, ["command-two"]);
    observe(
      "pending-job storage failure rolls back the durable replay receipt before retry",
      true,
      { retriedCommandId: "command-two" },
    );
    db = openDatabase(dbPath);
    db.run(
      "CREATE TRIGGER reject_ack BEFORE UPDATE ON pending_command WHEN NEW.acknowledged=2 BEGIN SELECT RAISE(ABORT,'fixture acknowledgment rejection'); END",
    );
    db.close();
    await child("ack", ["command-two"], configPath, false);
    db = openDatabase(dbPath);
    assert.equal(
      db
        .query<{ acknowledged: number }, []>(
          "SELECT acknowledged FROM pending_command WHERE id='command-two'",
        )
        .get()!.acknowledged,
      1,
    );
    db.run("DROP TRIGGER reject_ack");
    db.close();
    commands = [];
    assert.deepEqual((await child("commands")).result.ids, []);
    assert.deepEqual(acknowledgments, ["command-one", "command-two", "command-two"]);
    db = openDatabase(dbPath);
    assert.equal(
      db
        .query<{ acknowledged: number }, []>(
          "SELECT acknowledged FROM pending_command WHERE id='command-two'",
        )
        .get()!.acknowledged,
      2,
    );
    db.close();
    observe(
      "accepted command acknowledgment survives local completion failure without redelivering work after restart",
      true,
      { commandId: "command-two", acknowledgments: [...acknowledgments], pending: [] },
    );
    const heartbeat = (await child("heartbeat")).result;
    assert.equal(heartbeat.runnerId, runnerId);
    assert.deepEqual(heartbeatBodies.at(-1), {});
    assert.deepEqual(heartbeatBodies.at(-2), { repositories: ["local/fixture"] });
    let shift = 0;
    const retryShapes = () => (shift += 10 * 60_000);
    const configured = openRunnerDaemon({
      ...config,
      allowedRepositories: ["local/fixture"],
      concurrency: 4,
      sampleHost: () => ({ cpuPercent: 12.5, osId: "debian", runnerVersion: "1.4.0" }),
      now: () => Date.now() + shift,
    });
    try {
      assert.equal(configured.capacity(), 4);
      await configured.heartbeat();
      assert.deepEqual(heartbeatBodies.at(-1), {
        cpuPercent: 12.5,
        osId: "debian",
        runnerVersion: "1.4.0",
        capacity: 4,
        ceiling: 4,
      });
      heartbeatResponse = { leases: [], fenced: [], concurrency: 2 };
      await configured.heartbeat();
      assert.equal(configured.capacity(), 2);
      heartbeatResponse = { leases: [], fenced: [], concurrency: 9 };
      await configured.heartbeat();
      assert.equal((heartbeatBodies.at(-1) as { capacity: number }).capacity, 2);
      assert.equal(configured.capacity(), 4);
      assert.equal(configured.conversationCapacity(), 0);
      const talking = openRunnerDaemon({ ...config, concurrency: 1, conversationConcurrency: 2 });
      try {
        assert.equal(talking.conversationCapacity(), 2);
        const sent = heartbeatBodies.length;
        await talking.heartbeat();
        const attempts = heartbeatBodies.slice(sent) as Record<string, unknown>[];
        assert.equal(attempts[0]!.conversationConcurrency, 2);
        assert.deepEqual(attempts.at(-1), { capacity: 1, ceiling: 1 });
      } finally {
        talking.close();
      }
      assert.throws(() => openRunnerDaemon({ ...config, conversationConcurrency: 17 }));
      const pending = {
        name: "impeccable",
        version: "2.5.0",
        sha256: "a".repeat(64),
        status: "pending" as const,
      };
      const reported = { ...pending, waiting: 2 };
      await configured.heartbeat([reported]);
      assert.deepEqual((heartbeatBodies.at(-1) as { skills?: unknown }).skills, [pending]);
      const runtime = { tool: "node", version: "22", status: "installed" as const };
      const sent = heartbeatBodies.length;
      retryShapes();
      await configured.heartbeat([reported], [runtime]);
      const sentBodies = heartbeatBodies.slice(sent) as {
        skills?: unknown;
        runtimes?: unknown;
        accounts?: unknown;
      }[];
      assert.deepEqual(sentBodies[0]?.accounts, { protocol: 1, bindings: [] });
      const attempts = sentBodies.filter((body) => body.accounts === undefined);
      assert.deepEqual(
        attempts.map((body) => [body.skills, body.runtimes]),
        [
          [[reported], [runtime]],
          [[reported], [runtime]],
          [[reported], undefined],
          [[pending], undefined],
        ],
      );
      const agent = { agent: "claude" as const, version: "2.0.0", status: "current" as const };
      const agentStart = heartbeatBodies.length;
      retryShapes();
      await configured.heartbeat([reported], [runtime], [agent]);
      const withAgents = (
        heartbeatBodies.slice(agentStart) as {
          skills?: unknown;
          runtimes?: unknown;
          agents?: unknown;
          accounts?: unknown;
        }[]
      ).filter((body) => body.accounts === undefined);
      assert.deepEqual(
        withAgents.map((body) => [body.skills, body.runtimes, body.agents]),
        [
          [[reported], [runtime], [agent]],
          [[reported], [runtime], [agent]],
          [[reported], [runtime], undefined],
          [[reported], undefined, undefined],
          [[pending], undefined, undefined],
        ],
      );
      const cursorStart = heartbeatBodies.length;
      heartbeatResponse = { leases: [], fenced: [], observedAt: 1234 };
      retryShapes();
      await configured.heartbeat(undefined, undefined, undefined, []);
      heartbeatResponse = { leases: [], fenced: [] };
      retryShapes();
      await configured.heartbeat(undefined, undefined, undefined, []);
      const cursors = (
        heartbeatBodies.slice(cursorStart) as { liveAfter?: number; accounts?: unknown }[]
      )
        .filter((body) => body.accounts === undefined)
        .map((body) => body.liveAfter);
      assert.equal(cursors[0], 0);
      assert.equal(cursors.filter((cursor) => cursor !== undefined).length, 2);
      assert.equal(
        cursors.find((cursor, index) => index > 0 && cursor !== undefined),
        1234,
      );
    } finally {
      heartbeatResponse = { leases: [], fenced: [] };
      configured.close();
    }
    assert.throws(() => openRunnerDaemon({ ...config, allowedRepositories: [], concurrency: 0 }));
    assert.throws(() => openRunnerDaemon({ ...config, allowedRepositories: [], concurrency: 17 }));
    const unacknowledged = {
      ...command,
      id: "unacknowledged-before-expiry",
      issuedAt: Date.now() - 120_000,
      expiresAt: Date.now() - 60_000,
    };
    commands = [wrapped(unacknowledged)];
    assert.deepEqual((await child("commands")).result.ids, ["unacknowledged-before-expiry"]);
    heartbeatResponse = {
      leases: [{ runId: "run-one", generation: 1, expiresAt: Date.now() + 60_000 }],
      fenced: [{ runId: "run-old", generation: 2 }],
    };
    assert.deepEqual((await child("leases")).result, heartbeatResponse);
    assert.deepEqual((await child("events")).result, {
      first: { duplicate: false },
      replay: { duplicate: true },
    });
    assert.equal(workRequests.length, 3);
    assert(!JSON.stringify(workRequests).includes(runGrant));
    assert(!readFileSync(statePath, "utf8").includes(runGrant));
    assert(!readFileSync(dbPath).includes(Buffer.from(runGrant)));
    observe(
      "heartbeat returns validated leases and fences while events use a separate in-memory bearer grant",
      true,
      { heartbeat: heartbeatResponse, requests: [...workRequests], deliveredEvents },
    );
    commands = [wrapped({ ...command, id: "command-review", type: "review", runId: "run-review" })];
    assert.deepEqual((await child("commands")).result.ids, [
      "unacknowledged-before-expiry",
      "command-review",
    ]);
    await child("ack", ["command-review"]);
    commands = [];
    const requestsBeforeInvalid = requests.length;
    assert.deepEqual((await child("invalid-work")).result, { rejected: 6 });
    assert.equal(requests.length, requestsBeforeInvalid);
    const validHeartbeat = heartbeatResponse;
    for (const malformed of [
      { leases: [], fenced: [], unexpected: true },
      { leases: [{ runId: "run-one", generation: 0, expiresAt: 1 }], fenced: [] },
    ]) {
      heartbeatResponse = malformed;
      await child("leases", [], configPath, false);
    }
    heartbeatResponse = validHeartbeat;
    for (const malformed of [
      { token: runGrant, expiresAt: 1 },
      { token: runGrant, expiresAt: Date.now() + 60_000, credential: "forbidden" },
      { token: "invalid", expiresAt: Date.now() + 60_000 },
    ]) {
      grantResponse = malformed;
      await child("events", [], configPath, false);
    }
    // Why: A fresh grant, so the rest of the probe doesn't depend on how long the steps above took.
    grantResponse = { token: runGrant, expiresAt: Date.now() + 60_000 };
    eventResponse = { duplicate: false, unexpected: true };
    await child("events", [], configPath, false);
    eventResponse = undefined;
    observe(
      "invalid work identities, generations, bearer tokens and server response fields fail closed",
      true,
      {
        localRejections: 9,
        malformedHeartbeatResponses: 2,
        malformedGrantResponses: 3,
        malformedEventResponses: 1,
      },
    );
    assert.deepEqual((await child("results")).result, {
      first: { duplicate: false },
      replay: { duplicate: true },
    });
    assert.deepEqual((await child("answers")).result, {
      first: {
        answers: [
          { sequence: 2, answer: "Include archived rows." },
          { sequence: 5, answer: "Keep existing columns." },
        ],
      },
      next: { answers: [] },
    });
    const beforeInvalidResults = requests.length;
    assert.deepEqual((await child("invalid-results")).result, { rejected: 6 });
    assert.equal(requests.length, beforeInvalidResults);
    resultResponse = { duplicate: false, rawOutput: "forbidden" };
    await child("results", [], configPath, false);
    resultResponse = undefined;
    const malformedReplies = [
      { answers: [{ sequence: 0, answer: "invalid" }] },
      { answers: [{ sequence: 1, answer: "" }] },
      { answers: [{ sequence: 2, answer: "valid", rawOutput: "forbidden" }] },
      {
        answers: [
          { sequence: 2, answer: "first" },
          { sequence: 2, answer: "duplicate" },
        ],
      },
      {
        answers: [
          { sequence: 5, answer: "first" },
          { sequence: 2, answer: "out of order" },
        ],
      },
      { answers: [], unexpected: true },
    ];
    for (const malformed of malformedReplies) {
      answersResponse = malformed;
      await child("answers", [], configPath, false);
    }
    answersResponse = { answers: [{ sequence: 2, answer: "older than requested cursor" }] };
    await child("answers", [], configPath, false);
    answersResponse = undefined;
    resultFenced = true;
    assert.deepEqual((await child("fenced-result")).result, { status: 409 });
    resultFenced = false;
    observe(
      "results and ordered question answers validate strict payloads and expose safe numeric fencing status",
      true,
      {
        resultPayloads: results.size,
        localRejections: 6,
        malformedResponses: malformedReplies.length + 2,
        fencedStatus: 409,
      },
    );
    active.clear();
    const count = requests.length;
    await child("heartbeat", [], configPath, false);
    assert.equal(requests.length, count);
    const hostileConfig = join(root, "wrong-host.json");
    writeFileSync(
      hostileConfig,
      JSON.stringify({
        ...config,
        root: join(root, "wrong-host"),
        controlPlaneUrl: config.controlPlaneUrl.replace("localhost", "127.0.0.1"),
      }),
    );
    const enrollmentCount = enrollmentBodies.length;
    await child("enroll", [], hostileConfig, false);
    assert.equal(enrollmentBodies.length, enrollmentCount);
    const untrustedConfig = join(root, "wrong-trust.json");
    writeFileSync(
      untrustedConfig,
      JSON.stringify({
        ...config,
        root: join(root, "wrong-trust"),
        serverCa: untrusted.cert,
      }),
    );
    await child("enroll", [], untrustedConfig, false);
    assert.equal(enrollmentBodies.length, enrollmentCount);
    for (const body of enrollmentBodies)
      assert.deepEqual(Object.keys(body).sort(), ["name", "token"]);
    assert.equal(new Set(pids).size, pids.length);
    observe(
      "revoked runner identity, mismatched server hostname and untrusted server CA fail before application delivery",
      true,
      {
        processCount: pids.length,
        revocationRejected: requests.length === count,
        hostnameRejected: enrollmentBodies.length === enrollmentCount,
      },
    );
    const previousToken = readSecretFile(tokenPath);
    const daemon = openRunnerDaemon({ ...config, allowedRepositories: ["local/fixture"] });
    const heldPaths = ["/v1/commands", "/v1/heartbeat"];
    try {
      runnerId = "runner-repaired";
      const token = runnerToken("z");
      active.add(workspaceTokenHash(previousToken!));
      const entered: Promise<void>[] = [];
      const releases: (() => void)[] = [];
      for (const path of heldPaths) {
        const arrived = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        entered.push(arrived.promise);
        releases.push(released.resolve);
        held.set(path, { entered: arrived.resolve, wait: released.promise });
      }
      const outstanding = Promise.allSettled([daemon.pollCommands(), daemon.heartbeat()]);
      await Promise.all(entered);
      active.clear();
      joined = { runnerToken: token };
      await daemon.enroll("Replacement runner", "t".repeat(43));
      releases.forEach((release) => release());
      const responses = await outstanding;
      assert(
        responses.every(
          (result) =>
            result.status === "rejected" &&
            result.reason instanceof Error &&
            /identity changed/.test(result.reason.message),
        ),
      );
      held.clear();
      assert.equal(readSecretFile(tokenPath), token);
      assert.deepEqual(daemon.pendingCommands(), []);
      active.add(workspaceTokenHash(token));
      commands = [wrapped(unacknowledged)];
      const afterRepair = await daemon.pollCommands();
      assert.deepEqual(afterRepair.rejected, ["identity_mismatch"]);
      observe("joining again fences open responses and never revives old work", true, {
        runnerId,
        rejectedResponses: responses.length,
        afterRepair,
      });
    } finally {
      daemon.close();
    }
  } finally {
    await address.stop();
  }
}

export async function serverIdentity(root: string): Promise<{ key: string; cert: string }> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const process = Bun.spawn(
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
      "server.key",
      "-out",
      "server.pem",
      "-days",
      "1",
      "-sha256",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    {
      cwd: root,
      env: { PATH: "/usr/bin:/bin", HOME: root },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const [exit, error] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  assert.equal(exit, 0, error);
  return {
    key: readFileSync(join(root, "server.key"), "utf8"),
    cert: readFileSync(join(root, "server.pem"), "utf8"),
  };
}
