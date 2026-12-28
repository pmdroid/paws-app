import { afterEach, expect, test } from "bun:test";
import { createPublicKey, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from "node:fs";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadEnv, loadRunnerRoles } from "../src/config";
import { readSecretFile, saveSecret, useDatabaseSecrets } from "../src/credentials";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  getRun,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  secretRowsSteps,
} from "../src/db";
import {
  ensureRunnerCoordinator,
  openRunnerServices,
  startRunnerHttp,
  type RunnerHttp,
} from "../src/runner-coordinator";
import { createRunnerKey } from "../src/runner-identity";
import { verifyRunnerCommand, type SignedRunnerCommand } from "../src/runner-protocol";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { answeredCandidate } from "./published-candidate";
import { repositoryBinding } from "./repository-binding";
import { repositorySourceFor } from "../src/local-repositories";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function withSecretKey(value: string) {
  const previous = process.env.PAWS_SECRET_KEY;
  process.env.PAWS_SECRET_KEY = value;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.PAWS_SECRET_KEY;
    else process.env.PAWS_SECRET_KEY = previous;
  });
}

function home(name: string) {
  const dir = mkdtempSync(join(tmpdir(), `paws-${name}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const secrets = join(dir, "secrets");
  mkdirSync(secrets, { mode: 0o700 });
  return { dir, secrets, root: join(secrets, "runner-identity") };
}

function listeningSockets(): Set<string> {
  const owned = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    const path = `/proc/self/fd/${fd}`;
    const link = existsSync(path) ? readlinkSync(path) : "";
    const match = /^socket:\[(\d+)\]$/.exec(link);
    if (match) owned.add(match[1]!);
  }
  const listening = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(table)) continue;
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] === "0A" && owned.has(fields[9]!)) listening.add(fields[9]!);
    }
  }
  return listening;
}

async function serverTls(dir: string) {
  const key = join(dir, "server.key");
  const cert = join(dir, "server.pem");
  const openssl = Bun.spawn(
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
      key,
      "-out",
      cert,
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
      env: { PATH: "/usr/bin:/bin", HOME: dir },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  expect(await openssl.exited).toBe(0);
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

test("a worker dispatches through web without a listener or a second authority", async () => {
  withSecretKey(randomBytes(32).toString("base64"));
  const { db, close } = await tempStore();
  cleanup.push(close);
  const eventKey = Buffer.alloc(32, 7);
  const errors: unknown[] = [];
  const onError = (error: unknown) => errors.push(error);

  const web = home("runner-web");
  const webSecrets = await useDatabaseSecrets(db, web.secrets);
  const ensured = await ensureRunnerCoordinator(web.root);
  expect(ensured.created).toBe(true);
  const rowsBefore = (await db.run(secretRowsSteps)).map((row) => row.name).sort();

  const tls = await serverTls(web.dir);
  const webServices = await openRunnerServices({ db, root: web.root, eventKey, onError });
  cleanup.push(() => webServices.stop());
  const gitHost = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (from) =>
      Response.json(new URL(from.url).pathname, {
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      }),
  });
  cleanup.push(() => gitHost.stop(true));
  const handedOut = join(web.root, "agent-read-tokens.json");
  await saveSecret(handedOut, JSON.stringify(["ghs_from_an_earlier_paws"]));
  const revoked: string[] = [];
  let http: RunnerHttp | undefined = await startRunnerHttp(webServices, {
    root: web.root,
    tls,
    port: 0,
    repositoryAccess: {
      revokeToken: async (token) => void revoked.push(token),
      source: repositorySourceFor({
        gitAccess: async (name) => ({
          state: "ready",
          value: { url: `http://127.0.0.1:${gitHost.port}/${name}.git`, signIn: null },
        }),
      }),
    },
  });
  cleanup.push(() => http?.stop());
  await waitFor(() => readSecretFile(handedOut) === null);
  expect(revoked).toEqual(["ghs_from_an_earlier_paws"]);
  await webSecrets.close();

  const worker = home("runner-worker");
  const workerSecrets = await useDatabaseSecrets(db, worker.secrets);
  const socketsBefore = listeningSockets();
  const dispatch = await openRunnerServices({ db, root: worker.root, eventKey, onError });
  cleanup.push(() => dispatch.stop());
  expect(listeningSockets()).toEqual(socketsBefore);
  expect("port" in dispatch).toBe(false);
  expect(dispatch.signingKeys).toEqual(ensured.signingKeys);
  expect((await db.run(secretRowsSteps)).map((row) => row.name).sort()).toEqual(rowsBefore);
  expect(existsSync(join(worker.root, "runner-authority.json"))).toBe(false);

  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "dispatch-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "dispatch-org", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "dispatch-org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin" as const,
    authenticatedAt: now,
    teamIds: [],
  };
  const clientDir = mkdtempSync(join(tmpdir(), "paws-runner-client-"));
  cleanup.push(() => rmSync(clientDir, { recursive: true, force: true }));
  const client = await createRunnerKey(join(clientDir, "client"));
  const enrollment = await http.control.createEnrollment(principal, { name: "Fixture VM" });
  const enrolled = await http.hostEnrollment(
    new Request("https://localhost/api/runner-enrollments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: enrollment.token, name: enrollment.name, csr: client.csr }),
    }),
  );
  expect(enrolled.status).toBe(200);
  const identity = (await enrolled.json()) as { certificate: string; runnerId: string };
  await http.control.setStatus(principal, identity.runnerId, "active");
  const peer = { cert: identity.certificate, key: readFileSync(client.keyPath, "utf8") };

  const item = await insertQueuedItem(db, {
    id: "dispatch-item",
    now,
    sessionKey: "dispatch-session",
  });
  const { run } = await beginImplementRun(db, item.id, now);
  await recordLinearInstallation(db, {
    organizationId: "dispatch-org",
    oauthClientId: "fixture-app",
    appUserId: "fixture-app-user",
    sessionId: "dispatch-session",
    teamId: "fixture-team",
    observedAtMs: now,
  });
  await bindLinearSessionTask(db, "dispatch-session", item.delegationId);
  const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
  await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
  await seed(db, (q) =>
    q.orm.insert(q.t.workspaceRepository).values({
      workspaceId: workspace.id,
      repository: "fixture/repository",
      teamId: "fixture-team",
    }),
  );
  await dispatch.work.assign({
    id: workspaceId(),
    type: "run",
    runnerId: identity.runnerId,
    workspaceId: workspace.id,
    runId: run.id,
    itemId: item.id,
    generation: 1,
    issuedAt: now,
    expiresAt: now + 300_000,
    repository,
    profile: { agent: "codex", model: "scripted" },
    prompt: "Implement fixture.",
  });

  await expect(
    exchange(http.port, "/v1/commands", tls.cert, undefined, { cert: tls.cert, key: tls.key }),
  ).rejects.toThrow();
  const delivered = await exchange<{ commands: SignedRunnerCommand[] }>(
    http.port,
    "/v1/commands",
    tls.cert,
    undefined,
    peer,
  );
  expect(delivered.commands).toHaveLength(1);
  const verified = verifyRunnerCommand(delivered.commands[0], {
    trustedKeys: new Map([
      [ensured.signingKeys[0].keyId, createPublicKey(ensured.signingKeys[0].publicKeyPem)],
    ]),
    runnerId: identity.runnerId,
    workspaceId: workspace.id,
    now: Date.now(),
    allowedRepositories: ["fixture/repository"],
    claimCommand: () => true,
  });
  if (!verified.ok) throw new Error("The worker's command did not verify with web's key.");
  const command = verified.command;

  const grant = await exchange<{ token: string }>(
    http.port,
    `/v1/runs/${run.id}/grant`,
    tls.cert,
    { commandId: command.id, generation: 1 },
    peer,
  );
  const result = {
    executionId: workspaceId(),
    commandId: command.id,
    role: "implementer",
    stopReason: "end_turn",
    timedOut: false,
    cancelled: false,
    authRequired: false,
    agentExited: true,
    candidateSha: "b".repeat(40),
  };
  const gitPath = (generation: number, name = "repository") =>
    `/v1/runs/${run.id}/git/${generation}/fixture%2F${name}/info/refs?service=git-upload-pack`;
  const clone = (path: string, token = grant.token) =>
    exchange<string>(http!.port, path, tls.cert, undefined, peer, token);
  expect(await clone(gitPath(1))).toBe("/fixture/repository.git/info/refs");
  await expect(clone(gitPath(1), "x".repeat(43))).rejects.toThrow(/HTTP 403/);
  await expect(clone(gitPath(1, "other"))).rejects.toThrow(/HTTP 403/);
  await expect(clone(gitPath(2))).rejects.toThrow(/HTTP 409/);
  await answeredCandidate(db, { runId: run.id, generation: 1 }, result.candidateSha);
  const resultPath = `/v1/runs/${run.id}/result`;
  await expect(
    exchange(http.port, resultPath, tls.cert, { generation: 1, result }, peer, "x".repeat(43)),
  ).rejects.toThrow(/HTTP 403/);
  await expect(
    exchange(http.port, resultPath, tls.cert, { generation: 2, result }, peer, grant.token),
  ).rejects.toThrow(/HTTP 409/);
  expect(await dispatch.results.read(run.id, 1, command.id)).toBeNull();
  const accepted = await exchange<{ duplicate: boolean }>(
    http.port,
    resultPath,
    tls.cert,
    { generation: 1, result },
    peer,
    grant.token,
  );
  expect(accepted.duplicate).toBe(false);
  expect(await dispatch.results.read(run.id, 1, command.id)).toEqual(
    expect.objectContaining({ commandId: command.id, candidateSha: "b".repeat(40) }),
  );

  await http.stop();
  http = undefined;
  expect((await getRun(db, run.id))?.status).toBe("active");
  expect(await dispatch.results.read(run.id, 1, command.id)).not.toBeNull();
  await workerSecrets.close();
  const replacement = home("runner-web-replacement");
  const replacementSecrets = await useDatabaseSecrets(db, replacement.secrets);
  cleanup.push(() => replacementSecrets.close());
  http = await startRunnerHttp(webServices, { root: replacement.root, tls, port: 0 });
  const heartbeat = await exchange<{ leases: { runId: string }[] }>(
    http.port,
    "/v1/heartbeat",
    tls.cert,
    {},
    peer,
  );
  expect(heartbeat.leases.map((lease) => lease.runId)).toEqual([run.id]);
  expect(errors).toEqual([]);
}, 30_000);

test("a worker dispatches to runners without runner listener settings", () => {
  const dir = home("runner-roles").dir;
  const env = loadEnv({ PAWS_HOME: dir });
  const root = join(dir, "secrets", "runner-identity");
  expect(loadRunnerRoles({}, env, "worker", "remote")).toEqual({
    listener: null,
    dispatch: { root },
  });
  expect(loadRunnerRoles({}, env, "worker", undefined)).toEqual({ listener: null, dispatch: null });
  const listening = { PAWS_RUNNER_HOST: "runner.example.invalid", PAWS_RUNNER_PORT: "9443" };
  expect(loadRunnerRoles(listening, env, "worker", undefined)).toEqual({
    listener: null,
    dispatch: { root },
  });
  for (const role of ["all", "web"] as const) {
    const roles = loadRunnerRoles(listening, env, role, "remote");
    expect(roles.listener).toEqual(expect.objectContaining({ port: 9443, root }));
    expect(roles.dispatch).toEqual({ root });
  }
  expect(loadRunnerRoles({}, env, "all", "remote")).toEqual({ listener: null, dispatch: null });
});

function exchange<T = Record<string, unknown>>(
  port: number,
  path: string,
  ca: string,
  body?: unknown,
  peer?: { cert: string; key: string },
  token?: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = request(
      {
        hostname: "localhost",
        port,
        path,
        ca,
        ...peer,
        agent: false,
        minVersion: "TLSv1.3",
        method: bytes ? "POST" : "GET",
        headers: {
          ...(bytes
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(bytes)),
              }
            : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        response.on("end", () => {
          if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()) as T);
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    outgoing.on("error", reject);
    if (bytes) outgoing.write(bytes);
    outgoing.end();
  });
}
