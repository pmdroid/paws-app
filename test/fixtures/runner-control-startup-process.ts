import { eq } from "drizzle-orm";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as plainRequest } from "node:http";
import { request } from "node:https";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
  refreshRepositoryCatalog,
  insertQueuedItem,
  getWorkItem,
  runnerNamedBindings,
} from "../../src/db";
import { seed, signInFixtureRunner } from "../pglite-fixtures";
import type { EnvSource } from "../../src/config";
import { startPaws } from "../../src/index";
import { setJournalSink } from "../../src/journal";
import { RUNNER_TOKEN_HEADER } from "../../src/runner-protocol";
import { createFakeRunnerTranscriptObjects } from "../../src/runner-transcripts";
import { issueWorkspaceSession, workspaceId, WORKSPACE_COOKIE } from "../../src/workspace";
import { seedGitHubWorkspace, mockGitHubSignInFetch } from "./github-sign-in";
import { migratedHome, withHomeStore } from "../helpers";
import { installPackagedPlugin } from "../packaged-plugin";

const nativeFetch = fetch;
globalThis.fetch = mockGitHubSignInFetch;
const mode = process.argv[2]!;
const enabled = mode === "enabled" || mode === "remote";
const source: EnvSource = { ...process.env, PAWS_PORT: "0", PAWS_HOST: "127.0.0.1" };
if (mode === "remote") source.PAWS_EXECUTION = "remote";
if (mode === "enabled") {
  source.PAWS_WEBHOOKS = "true";
}
const observations: { name: string; passed: boolean; observed: unknown }[] = [];
const observe = (name: string, observed: unknown) =>
  observations.push({ name, passed: true, observed });
const root = source.PAWS_HOME!;
const localAgent = join(root, "local-agent-launched");
if (mode === "remote") {
  const sentinel = join(root, "forbidden-local-agent.ts");
  writeFileSync(
    sentinel,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(localAgent)}, "launched"); process.exit(1);`,
  );
  process.env.PAWS_CODEX_ACP = `${process.execPath} ${sentinel}`;
}
if (mode === "invalid-execution") {
  source.PAWS_EXECUTION = "local";
  await assert.rejects(() => startPaws(source), /remote runner/);
  source.PAWS_EXECUTION = "remtoe";
  await assert.rejects(() => startPaws(source), /PAWS_EXECUTION must be remote/);
  assert(!existsSync(join(root, "paws.db")) && !existsSync(join(root, "pglite")));
  observe("local and unknown execution modes fail before opening production state", {
    databaseOpened: false,
  });
  console.log(JSON.stringify(observations));
  process.exit(0);
}
const ca = readFileSync(source.PAWS_TLS_CERT_PATH!, "utf8");
const browserServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  ...(mode === "disabled"
    ? {}
    : { tls: { key: readFileSync(source.PAWS_TLS_KEY_PATH!, "utf8"), cert: ca } }),
  fetch: () => new Response(null, { status: 503 }),
});
const browserPort = browserServer.port!;
source.PAWS_PORT = String(browserPort);
source.PAWS_PUBLIC_URL = `https://127.0.0.1:${browserPort}`;
if (mode === "disabled") {
  delete source.PAWS_PUBLIC_DASHBOARD;
  source.PAWS_SIGN_IN = "local";
  delete source.PAWS_TLS_KEY_PATH;
  delete source.PAWS_TLS_CERT_PATH;
  source.PAWS_PUBLIC_URL = `http://127.0.0.1:${browserPort}`;
}
if (mode === "transcripts-later") {
  await migratedHome(root);
  const paws = await startPaws(source, { server: browserServer });
  try {
    const health = await nativeFetch(`https://127.0.0.1:${browserPort}/health`, {
      tls: { ca },
    });
    assert.equal(health.status, 200);
  } finally {
    await paws.stop();
  }
  observe(
    "runner and GitHub App configuration serves the dashboard with default local transcripts",
    { health: 200 },
  );
  console.log(JSON.stringify(observations));
  process.exit(0);
}
if (mode === "proxy") {
  await browserServer.stop(true);
  delete source.PAWS_TLS_KEY_PATH;
  delete source.PAWS_TLS_CERT_PATH;
  Object.assign(source, {
    PAWS_PORT: "0",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_PUBLIC_URL: "https://paws.example.invalid",
    PAWS_RUNNER_HOST: "paws.example.invalid",
    PAWS_RUNNER_TLS_KEY_PATH: join(root, "gone.key"),
  });
  const lines: string[] = [];
  const restore = setJournalSink((line) => lines.push(line));
  await migratedHome(root);
  const paws = await startPaws(source, {
    runnerRepositoryAccess: {},
    runnerTranscriptObjects: createFakeRunnerTranscriptObjects(),
  });
  try {
    await paws.ready;
    const health = await nativeFetch(`http://127.0.0.1:${paws.server.port}/health`, {
      headers: { host: "paws.example.invalid" },
    });
    assert.equal(health.status, 200);
    const work = await nativeFetch(`http://127.0.0.1:${paws.server.port}/v1/commands`, {
      headers: { host: "paws.example.invalid", [RUNNER_TOKEN_HEADER]: "a".repeat(43) },
    });
    assert.equal(work.status, 403);
    const ignored = lines.filter((line) => line.includes("PAWS_RUNNER_"));
    assert.equal(ignored.length, 1);
    assert.match(
      ignored[0]!,
      /PAWS_RUNNER_HOST, PAWS_RUNNER_TLS_KEY_PATH are no longer used: runners connect to/,
    );
    observe("proxy mode serves runners on the dashboard address and names the ignored settings", {
      health: health.status,
      runner: work.status,
      ignored: ignored.length,
    });
  } finally {
    restore();
    await paws.stop();
  }
  console.log(JSON.stringify(observations));
  process.exit(0);
}
if (mode === "invalid") {
  source.PAWS_RUNNER_ENROLLMENT_HOST = "https://invalid.example/path";
  source.PAWS_RUNNER_ENROLLMENT_URL = "https://runners.example.invalid";
  await assert.rejects(() => startPaws(source), /hostname or IP/);
  assert(!existsSync(join(root, "paws.db")) && !existsSync(join(root, "pglite")));
  observe("invalid runner hostname fails before opening production state", {
    databaseOpened: false,
  });
  console.log(JSON.stringify(observations));
  process.exit(0);
}
if (mode === "remote") {
  mkdirSync(join(root, "secrets"), { recursive: true, mode: 0o700 });
  const config = join(root, "secrets", "runner-transcript-storage.json");
  writeFileSync(config, "invalid", { mode: 0o600 });
  await assert.rejects(
    () =>
      startPaws(source, {
        runnerRepositoryAccess: {},
      }),
    /configuration is missing or invalid/,
  );
  rmSync(config, { force: true });
  rmSync(join(root, "pglite"), { recursive: true, force: true });
}
if (enabled) await withHomeStore(root, (db) => installPackagedPlugin(db, "codex"));
else await migratedHome(root);
const paws = await startPaws(source, {
  server: browserServer,
  ...(enabled
    ? {
        runnerRepositoryAccess: {},
        ...(mode === "remote"
          ? {}
          : { runnerTranscriptObjects: createFakeRunnerTranscriptObjects() }),
      }
    : {}),
});
async function call<T = Record<string, unknown>>(
  port: number,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return await new Promise<{ status: number; body: T }>((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const send = mode === "disabled" ? plainRequest : request;
    const input = send(
      {
        hostname: "127.0.0.1",
        port,
        path,
        ca,
        minVersion: "TLSv1.3",
        agent: false,
        method: bytes ? "POST" : "GET",
        headers: {
          ...(bytes
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(bytes)),
              }
            : {}),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          try {
            resolve({
              status: response.statusCode!,
              body: (text
                ? response.headers["content-type"]?.startsWith("application/json")
                  ? JSON.parse(text)
                  : { text }
                : {}) as T,
            });
          } catch (error) {
            reject(error);
          }
        });
        response.on("error", reject);
      },
    );
    input.setTimeout(5000, () => input.destroy(new Error("Local runner HTTPS timed out")));
    input.once("error", reject);
    input.end(bytes);
  });
}
async function closed(port: number) {
  return await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(true));
  });
}
try {
  await paws.ready;
  if (mode === "disabled") {
    assert.equal((await call(browserPort, "/v1/commands")).status, 404);
    assert(!existsSync(join(root, "secrets", "runner-identity")));
    const anonymous = await call(browserPort, "/api/runners", undefined, {
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
    });
    assert.equal(anonymous.status, 401);
    observe("normal startup keeps runner control disabled without an HTTPS address", {
      authorityCreated: false,
      runnerStatus: 404,
      anonymousStatus: 401,
    });
  } else {
    const now = Date.now();
    const { userId, memberId, workspace } = await seedGitHubWorkspace(paws.store);
    const issued = await issueWorkspaceSession(paws.store, {
      userId,
      workspaceId: workspace.id,
      now,
    });
    const headers = {
      cookie: `${WORKSPACE_COOKIE}=${issued.token}`,
      origin: source.PAWS_PUBLIC_URL!,
      "x-paws-csrf": issued.session.csrfToken,
    };
    assert.equal((await call(browserPort, "/api/runners")).status, 401);
    const enrollPath = "/api/runners/enrollments";
    await refreshRepositoryCatalog(paws.store, async () => [
      {
        owner: "fixture",
        repo: "repository",
        remoteUrl: "https://github.com/fixture/repository.git",
        defaultBranch: "main",
      },
    ]);
    assert.equal(
      (
        await call(
          browserPort,
          enrollPath,
          { name: "Startup runner", kind: "vm_host" },
          { cookie: headers.cookie, origin: headers.origin },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(
          browserPort,
          enrollPath,
          { name: "Startup runner", kind: "vm_host" },
          { ...headers, origin: "https://foreign.invalid" },
        )
      ).status,
      403,
    );
    const enrollment = await call<{ token: string; name: string }>(
      browserPort,
      enrollPath,
      { name: "Startup runner", kind: "vm_host" },
      headers,
    );
    assert.equal(enrollment.status, 200);
    const claimed = await call<{ runnerToken: string; runnerId: string }>(
      browserPort,
      "/api/runner-enrollments",
      {
        token: enrollment.body.token,
        name: enrollment.body.name,
      },
    );
    assert.equal(claimed.status, 200);
    const runner = { [RUNNER_TOKEN_HEADER]: claimed.body.runnerToken };
    observe(
      "normal Paws HTTPS enrollment enforces sessions, Origin and CSRF before it hands out a runner token",
      {
        anonymousAdminStatus: 401,
        missingCsrfStatus: 403,
        foreignOriginStatus: 403,
        approved: true,
      },
    );
    const memberSession = await issueWorkspaceSession(paws.store, {
      userId: memberId,
      workspaceId: workspace.id,
      now,
    });
    const memberHeaders = {
      ...headers,
      cookie: `${WORKSPACE_COOKIE}=${memberSession.token}`,
      "x-paws-csrf": memberSession.session.csrfToken,
    };
    const healthPath = `/api/runners/${claimed.body.runnerId}/health`;
    for (const path of ["artifacts", "transcript/chunks"]) {
      assert.equal(
        (
          await call(
            browserPort,
            `/v1/runs/unknown/${path}`,
            {},
            { ...runner, authorization: `Bearer ${"A".repeat(43)}` },
          )
        ).status,
        403,
      );
    }
    await signInFixtureRunner(paws.store, claimed.body.runnerId, "codex");
    const [bound] = await runnerNamedBindings(paws.store, claimed.body.runnerId, workspace.id);
    await seed(paws.store, (q) =>
      q.orm
        .delete(q.t.agentAccountCredential)
        .where(eq(q.t.agentAccountCredential.accountId, bound!.accountId)),
    );
    const healthInput = { type: "probe", profile: { agent: "codex", model: null } };
    assert.equal((await call(browserPort, healthPath, healthInput, memberHeaders)).status, 403);
    const health = await call<{ commandId: string }>(browserPort, healthPath, healthInput, headers);
    assert.equal(health.status, 200);
    assert.equal((await call(browserPort, "/v1/heartbeat", {}, runner)).status, 200);
    const commands = await call<{ commands: unknown[] }>(
      browserPort,
      "/v1/commands",
      undefined,
      runner,
    );
    assert.equal(commands.body.commands.length, 1);
    const healthResult = {
      executionId: workspaceId(),
      commandId: health.body.commandId,
      account: { accountId: bound!.accountId, bindingId: bound!.bindingId },
      role: "implementer",
      stopReason: "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      models: [{ id: "scripted", name: "Scripted" }],
    };
    assert.equal((await call(browserPort, "/v1/health", healthResult, runner)).status, 200);
    const healthRead = await call<{ checks: { result: unknown }[] }>(
      browserPort,
      healthPath,
      undefined,
      memberHeaders,
    );
    assert.equal(healthRead.status, 200);
    assert.deepEqual(healthRead.body.checks[0]!.result, healthResult);
    observe(
      "normal runner monitoring composes persisted roles with actual runner heartbeat and health",
      { memberMutationStatus: 403, memberReadStatus: 200, healthPersisted: true },
    );
    if (mode === "enabled") {
      assert.equal(
        (
          await call(
            browserPort,
            `/api/runners/usage?runner=${claimed.body.runnerId}`,
            undefined,
            headers,
          )
        ).status,
        200,
      );
      observe("Production Paws startup wires the runner usage route", {
        runnerUsage: true,
      });
      const controlled = await insertQueuedItem(paws.store, {
        id: "startup-controlled",
        now,
      });
      await paws.store.run((q) =>
        q.exec(
          q.orm
            .update(q.t.workItem)
            .set({
              ownerUserId: userId,
              sessionKey: null,
              linearIssueId: null,
              linearIdentifier: null,
            })
            .where(eq(q.t.workItem.id, controlled.id)),
        ),
      );
      const available = await call<{ available: boolean; actions: string[] }>(
        browserPort,
        `/api/execution-controls?itemId=${controlled.id}`,
        undefined,
        headers,
      );
      assert.equal(available.status, 200);
      assert(available.body.available && available.body.actions.includes("stop"));
      const stopResult = await call(
        browserPort,
        "/api/execution-controls",
        {
          itemId: controlled.id,
          action: "stop",
          workItemId: controlled.id,
          version: (await getWorkItem(paws.store, controlled.id))!.version,
        },
        headers,
      );
      assert.equal(stopResult.status, 200);
      assert.equal((await getWorkItem(paws.store, controlled.id))?.state, "cancelled");
      observe(
        "Production Paws startup exposes scoped selected-item Stop through its actual orchestrator",
        {
          available: true,
          cancelled: true,
          origin: "Paws",
        },
      );
    }
    if (mode === "remote") {
      assert(!existsSync(localAgent), "remote startup must not launch a local ACP adapter");
      observe("remote startup does not launch a local agent from agent settings", {
        localAgentLaunched: false,
      });
    }
    assert.equal(
      (
        await call(
          browserPort,
          `/api/runners/${claimed.body.runnerId}/status`,
          { status: "revoked" },
          headers,
        )
      ).status,
      200,
    );
    assert.equal((await call(browserPort, "/v1/heartbeat", {}, runner)).status, 403);
    observe("an administrator revokes a runner on the running Paws", {
      revokedRunnerDenied: true,
    });
  }
} finally {
  await paws.stop();
}
assert(await closed(browserPort));
observe("normal shutdown closes the HTTPS listener", { mode, browserClosed: true });
console.log(JSON.stringify(observations));
