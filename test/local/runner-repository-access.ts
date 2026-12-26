import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
} from "../../src/db";
import { createRunnerControl } from "../../src/runner-control";
import {
  createRunnerKey,
  initializeRunnerAuthority,
  startRunnerListener,
} from "../../src/runner-identity";
import type { RunnerCommand } from "../../src/runner-protocol";
import { createRunnerRepositoryAccess } from "../../src/runner-repository-access";
import { createRunnerWork } from "../../src/runner-work";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../../src/workspace";
import { eq } from "drizzle-orm";
import { seed } from "../pglite-fixtures";
import { tempStore } from "../pglite";
import { repositoryBinding } from "../repository-binding";

export async function probeRunnerRepositoryAccess(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { db, close } = await tempStore();
  const activate = (id: string) =>
    db.run(function* (q) {
      yield* q.exec(
        q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, id)),
      );
    });
  const addRepository = (repository: string) =>
    seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository, teamId: "fixture-team" }),
    );
  let now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "fixture-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const bootstrap = await issueWorkspaceBootstrap(db, "fixture-repository", now);
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "fixture-repository",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(bootstrap),
    now,
  });
  const principal: WorkspacePrincipal = {
    workspaceId: workspace.id,
    userId,
    role: "admin",
    authenticatedAt: now,
    teamIds: [],
  };
  await addRepository("fixture/repository");
  const authorityRoot = join(root, "issuer");
  const authority = await initializeRunnerAuthority(authorityRoot);
  const client = await createRunnerKey(join(root, "client"));
  const control = createRunnerControl({
    store: db,
    authority,
    now: () => now,
    disconnect() {},
  });
  const pending = { name: "Repository VM", csr: client.csr };
  const identity = await control.enroll({
    ...pending,
    token: (await control.createEnrollment(principal, pending)).token,
  });
  const { runnerId } = identity;
  await activate(runnerId);
  now = Date.now();

  assert.equal(identity.status, "approved");
  if (identity.status !== "approved") throw new Error("Enrollment was not approved");
  const certificate = identity.certificate;
  const reviewRequest = { name: "Review VM", csr: client.csr };
  const reviewIdentity = await control.enroll({
    ...reviewRequest,
    token: (await control.createEnrollment(principal, reviewRequest)).token,
  });
  const reviewRunnerId = reviewIdentity.runnerId;
  await activate(reviewRunnerId);
  now = Date.now();
  assert.equal(reviewIdentity.status, "approved");
  if (reviewIdentity.status !== "approved") throw new Error("Review enrollment was not approved");
  const reviewCertificate = reviewIdentity.certificate;
  const work = createRunnerWork({
    store: db,
    keyId: "fixture",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    eventKey: Buffer.alloc(32, 7),
    now: () => now,
  });
  const added = "fixture/added";
  const commit = "c".repeat(40);
  const asked: string[] = [];
  let allowed = true;
  let duringLookup: (() => void | Promise<void>) | undefined;
  const endpoint = createRunnerRepositoryAccess({
    work,
    async granted(_runId, repository) {
      asked.push(repository);
      await duringLookup?.();
      return allowed ? { commit } : null;
    },
  });
  async function assigned(type: "run" | "review" = "run", targetRunner = runnerId) {
    const sessionId = workspaceId();
    const item = await insertQueuedItem(db, {
      id: workspaceId(),
      now,
      sessionKey: sessionId,
    });
    const { run } = await beginImplementRun(db, item.id, now);
    await recordLinearInstallation(db, {
      organizationId: "fixture-repository",
      oauthClientId: "fixture-app",
      appUserId: "fixture-app-user",
      sessionId,
      teamId: "fixture-team",
      observedAtMs: now,
    });
    await bindLinearSessionTask(db, sessionId, item.delegationId, {
      actorId: "fixture-owner",
    });
    const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
    await bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    const command: Extract<RunnerCommand, { type: "run" | "review" }> = {
      id: workspaceId(),
      runnerId: targetRunner,
      workspaceId: workspace.id,
      issuedAt: now,
      expiresAt: now + 300_000,
      type,
      runId: run.id,
      itemId: item.id,
      generation: 1,
      repository,
      profile: { agent: "codex", model: "scripted" },
      prompt: "Use the assigned repository.",
    };
    await work.assign(command);
    const grant = await work.issueGrant({
      runnerId: targetRunner,
      runId: run.id,
      commandId: command.id,
      generation: 1,
    });
    return { item, command, grant };
  }
  const tls = await serverIdentity(root);
  let listener: Awaited<ReturnType<typeof startRunnerListener>> | undefined;
  try {
    listener = await startRunnerListener({
      tls: { ...tls, ca: authority.certificate },
      async authorize(peer) {
        try {
          await control.authenticate(peer);
          return true;
        } catch {
          return false;
        }
      },
      async fetch(input, peer) {
        return (
          (await endpoint(input, (await control.authenticate(peer)).id)) ??
          new Response(null, { status: 404 })
        );
      },
    });
    async function exchange(
      assignment: Awaited<ReturnType<typeof assigned>>,
      options: { token?: string; body?: unknown; certificate?: boolean } = {},
    ) {
      const { command, grant } = assignment;
      const own = command.runnerId === reviewRunnerId ? reviewCertificate : certificate;
      const shown = options.certificate !== false;
      return send(listener!.port, tls.cert, `/v1/runs/${command.runId}/repository`, {
        key: shown ? readFileSync(client.keyPath, "utf8") : undefined,
        cert: shown ? own : undefined,
        body: options.body ?? { generation: 1, repository: added },
        token: options.token ?? grant.token,
      });
    }
    const first = await assigned();
    const answer = await exchange(first);
    assert.equal(answer.status, 200);
    assert.deepEqual(JSON.parse(answer.body), { commit });
    assert.equal(answer.cacheControl, "no-store");
    assert.deepEqual(asked, [added]);
    observe("a run learns the commit of an added repository, and no address or token", true, {
      status: answer.status,
      cacheControl: answer.cacheControl,
    });
    for (const access of ["read", "write"]) {
      const old = `/v1/runs/${first.command.runId}/repository-credential`;
      const response = await send(listener.port, tls.cert, old, {
        key: readFileSync(client.keyPath, "utf8"),
        cert: certificate,
        body: { generation: 1, access },
        token: first.grant.token,
      });
      assert.deepEqual([response.status, response.body], [404, ""]);
    }
    observe("the route that gave a runner a repository token is gone", true, { status: 404 });
    const review = await assigned("review", reviewRunnerId);
    assert.equal((await exchange(review)).status, 403);
    assert.equal((await exchange(first, { token: "x".repeat(43) })).status, 403);
    for (const [status, body] of [
      [409, { generation: 2, repository: added }],
      [403, { generation: 1, repository: first.command.repository.id }],
      [403, { generation: 1, repository: "https://github.com/fixture/added.git" }],
      [403, { generation: 1, repository: added, access: "read" }],
      [403, { generation: 1, repository: added, padding: "x".repeat(4096) }],
    ] as const)
      assert.equal((await exchange(first, { body })).status, status, JSON.stringify(body));
    await assert.rejects(exchange(first, { certificate: false }));
    assert.equal(asked.length, 1);
    allowed = false;
    assert.equal((await exchange(first)).status, 403);
    allowed = true;
    await work.finish(review.command.runId, review.command.generation);
    observe(
      "certificate, grant, generation and strict body are checked before the lookup, and a review gets nothing",
      true,
      { lookups: asked.length },
    );
    await work.finish(first.command.runId, first.command.generation);
    const scenarios: [
      string,
      (entry: Awaited<ReturnType<typeof assigned>>) => void | Promise<void>,
    ][] = [
      [
        "cancelled",
        ({ item }) =>
          db.run(function* (q) {
            yield* q.exec(
              q.orm
                .update(q.t.workItem)
                .set({ cancelRequested: 1 })
                .where(eq(q.t.workItem.id, item.id)),
            );
          }),
      ],
      [
        "changed repository",
        async ({ item }) => {
          await addRepository("other/other");
          await db.run(function* (q) {
            yield* q.exec(
              q.orm
                .update(q.t.workItemRepository)
                .set({
                  owner: "other",
                  repo: "other",
                  remoteUrl: "https://github.com/other/other.git",
                })
                .where(eq(q.t.workItemRepository.itemId, item.id)),
            );
          });
        },
      ],
      [
        "replaced generation",
        async ({ command }) => {
          await work.finish(command.runId, command.generation);
          await work.assign({ ...command, id: workspaceId(), generation: 2 });
        },
      ],
      [
        "expired lease",
        () => {
          now += 60_001;
        },
      ],
    ];
    const fenced: string[] = [];
    for (const [name, change] of scenarios) {
      const entry = await assigned();
      let changed = false;
      duringLookup = async () => {
        await change(entry);
        changed = true;
      };
      const response = await exchange(entry);
      duringLookup = undefined;
      assert(changed, `Mutation did not complete: ${name}`);
      assert([403, 409].includes(response.status), `${name}: ${response.status}`);
      assert(!response.body.includes(commit));
      fenced.push(name);
      const [current] = await db.run((q) =>
        q.all(
          q.orm
            .select({ generation: q.t.runnerWork.generation })
            .from(q.t.runnerWork)
            .where(eq(q.t.runnerWork.runId, entry.command.runId)),
        ),
      );
      await work.finish(entry.command.runId, current!.generation);
    }
    observe(
      "authorization is checked again after the lookup, and ended work gets no answer",
      true,
      { fenced },
    );
    const revoked = await assigned();
    duringLookup = () =>
      control.setStatus({ ...principal, authenticatedAt: now }, runnerId, "revoked");
    const denied = await exchange(revoked);
    assert.equal(denied.status, 403);
    assert(!denied.body.includes(commit));
    const persisted = JSON.stringify(
      await db.run((q) => q.all(q.orm.select().from(q.t.runnerWorkGrant))),
    );
    assert(!persisted.includes(revoked.grant.token));
    observe(
      "revoking the runner during the lookup denies the answer, and the store keeps only grant hashes",
      true,
      {
        status: denied.status,
        rawGrantPersisted: false,
      },
    );
  } finally {
    await listener?.stop();
    await close();
  }
}

async function serverIdentity(root: string) {
  const keyPath = join(root, "server-key.pem");
  const certPath = join(root, "server-cert.pem");
  const child = Bun.spawn(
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
      keyPath,
      "-out",
      certPath,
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
      env: { PATH: "/usr/bin:/bin", HOME: root },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const error = await new Response(child.stderr).text();
  assert.equal(await child.exited, 0, error);
  return { key: readFileSync(keyPath, "utf8"), cert: readFileSync(certPath, "utf8") };
}

async function send(
  port: number,
  ca: string,
  path: string,
  input: { key?: string; cert?: string; body: unknown; token: string },
) {
  return new Promise<{ status: number; body: string; cacheControl: string | undefined }>(
    (resolve, reject) => {
      const body = JSON.stringify(input.body);
      const outgoing = request(
        {
          hostname: "localhost",
          port,
          path,
          ca,
          key: input.key,
          cert: input.cert,
          agent: false,
          timeout: 3000,
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(body)),
            authorization: `Bearer ${input.token}`,
          },
        },
        (incoming) => {
          let text = "";
          incoming.on("data", (chunk) => {
            text += chunk;
          });
          incoming.on("end", () =>
            resolve({
              status: incoming.statusCode ?? 0,
              body: text,
              cacheControl: incoming.headers["cache-control"],
            }),
          );
          incoming.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.on("timeout", () => outgoing.destroy(new Error("Repository verification timeout")));
      outgoing.end(body);
    },
  );
}
