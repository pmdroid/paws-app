import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:https";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as store from "../src/db";
import { createRunnerControl } from "../src/runner-control";
import { openRunnerDaemon, RunnerRequestError } from "../src/runner-daemon";
import {
  createRunnerKey,
  initializeRunnerAuthority,
  startRunnerListener,
} from "../src/runner-identity";
import { runnerFailureStatus, type RunnerCommand, type RunnerResult } from "../src/runner-protocol";
import * as bundles from "../src/runner-bundles";
import { createFakeRunFileObjects, RunFileStorageError } from "../src/run-files";
import { openRunnerRuntime } from "../src/runner-runtime";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import * as ws from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { serverIdentity } from "./local/runner-daemon";
import { waitFor } from "./wait-for";

const linuxUser =
  process.platform === "linux" && process.getuid!() !== 0 && process.getgid!() !== 0;

function git(args: string[], cwd: string) {
  const child = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

const METADATA = {
  role: "implementer" as const,
  stopReason: "end_turn" as const,
  timedOut: false,
  cancelled: false,
  authRequired: false,
  agentExited: true,
  sessionId: "agent-session",
  closeoutReport: "Closeout passed every check.",
  tokens: 1234,
};

type Coordinator = "bundles" | "absent";

describe.skipIf(!linuxUser)("runner bundle handoff", () => {
  let root: string, db: store.Db, close: () => Promise<void>, work: RunnerWork;
  let objects: ReturnType<typeof createFakeRunFileObjects>, bundleStore: bundles.RunBundles;
  const stopped: (() => Promise<void>)[] = [];
  const privateKey = generateKeyPairSync("ed25519").privateKey;
  beforeEach(async () => {
    ({ db, close } = await tempStore());
    root = tempHome();
    work = createRunnerWork({ store: db, keyId: "k", privateKey, eventKey: Buffer.alloc(32, 7) });
    objects = createFakeRunFileObjects();
    bundleStore = bundles.createRunBundles({ db, work, objects, key: randomBytes(32) });
  }, 60_000);
  afterEach(async () => {
    for (const stop of stopped.splice(0)) await stop();
    await close();
    rmSync(root, { recursive: true, force: true });
  }, 60_000);

  async function enrolled() {
    const now = Date.now();
    const org = "bundle-org";
    const user = { id: ws.workspaceId(), linearUserId: org, name: org, email: `${org}@x.y` };
    const userId = await store.putWorkspaceUser(db, user);
    const tokenHash = ws.workspaceTokenHash(await ws.issueWorkspaceBootstrap(db, org, now));
    const { id: workspaceId } = await store.consumeWorkspaceBootstrap(db, {
      ...{ id: ws.workspaceId(), organizationId: org, name: org, userId, tokenHash, now },
    });
    const principal = { workspaceId, userId, role: "admin" as const, authenticatedAt: now };
    const repo = { workspaceId, repository: "fixture/repository", teamId: "team" };
    await seed(db, (q) => q.orm.insert(q.t.workspaceRepository).values(repo));
    const authority = await initializeRunnerAuthority(join(root, "issuer"));
    const control = createRunnerControl({ store: db, authority, disconnect() {} });
    const pending = { name: "runner", csr: (await createRunnerKey(join(root, "runner"))).csr };
    const { token } = await control.createEnrollment({ ...principal, teamIds: [] }, pending);
    const { runnerId } = await control.enroll({ ...pending, token });
    await seed(db, (q) =>
      q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
    );
    const item = await store.insertQueuedItem(db, { id: "item", now, sessionKey: "item" });
    const { run } = await store.beginImplementRun(db, item.id, now);
    await store.recordLinearInstallation(db, {
      ...{ organizationId: org, oauthClientId: "app", appUserId: "app-user" },
      ...{ sessionId: "item", teamId: "team", observedAtMs: now },
    });
    await store.bindLinearSessionTask(db, "item", item.delegationId, { actorId: org });
    return { workspaceId, runnerId, runId: run.id, itemId: item.id };
  }

  /**
   * The runner daemon's own HTTPS client, enrolled against a listener that serves Paws' bundle
   * route. `wire` makes the listener answer the next finishes with 404, as a Paws instance
   * without the route would, or drop the receipt after storing it, as a lost response would.
   */
  async function httpsBundles(
    runnerId: string,
    order: string[],
    wire: { finish404: number; loseFinish: number },
  ) {
    const authority = await initializeRunnerAuthority(join(root, "wire-issuer"));
    const server = await serverIdentity(join(root, "wire-server"));
    const route = bundles.createRunBundlesHttp(bundleStore);
    const peers = new Set<string>();
    const identity = { runnerId: "runner-wire", workspaceId: "workspace-wire" };
    const enrollment = createServer(server, async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const issued = await authority.issue(JSON.parse(Buffer.concat(chunks).toString()).csr);
      peers.add(issued.fingerprint);
      const publicKeyPem = generateKeyPairSync("ed25519")
        .publicKey.export({ type: "spki", format: "pem" })
        .toString();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...{ ...identity, status: "approved", certificate: issued.pem },
          ...{ authority: authority.certificate, signingKeys: [{ keyId: "k", publicKeyPem }] },
        }),
      );
    });
    await new Promise<void>((resolve) => enrollment.listen(0, "127.0.0.1", resolve));
    const listener = await startRunnerListener({
      tls: { ...server, ca: authority.certificate },
      authorize: (peer) => peers.has(peer.fingerprint),
      async fetch(request) {
        const finish = new URL(request.url).pathname.endsWith("/bundles/finish");
        if (finish && wire.finish404 > 0) {
          wire.finish404--;
          order.push("finish 404");
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        const response =
          (await route(request, runnerId)) ?? Response.json({ error: "?" }, { status: 404 });
        if (!finish || !response.ok) return response;
        const receipt = (await response.clone().json()) as { kind: string; sequence: number };
        order.push(`ready ${receipt.kind} ${receipt.sequence}`);
        if (wire.loseFinish <= 0) return response;
        wire.loseFinish--;
        return Response.json({ error: "Bad gateway" }, { status: 502 });
      },
    });
    const address = enrollment.address();
    if (!address || typeof address === "string") throw new Error("Enrollment has no port");
    const daemon = openRunnerDaemon({
      root: join(root, "wire-daemon"),
      controlPlaneUrl: `https://localhost:${address.port}`,
      runnerApiUrl: `https://localhost:${listener.port}`,
      serverCa: server.cert,
    });
    stopped.push(async () => {
      daemon.close();
      await listener.stop();
      await new Promise((resolve) => enrollment.close(resolve));
    });
    await daemon.enroll("bundle-wire", "t".repeat(43));
    return daemon;
  }

  async function fixture(
    options: {
      coordinator?: Coordinator;
      checkpoints?: number;
      bigFile?: boolean;
      /** Send bundles through the runner daemon's HTTPS client to Paws' bundle route. */
      https?: boolean;
      account?: { accountId: string; bindingId: string };
    } = {},
  ) {
    const base = await enrolled();
    const source = join(root, "source");
    mkdirSync(source);
    git(["init", "-q", "-b", "main"], source);
    writeFileSync(join(source, "file.txt"), "base\n");
    git(["add", "."], source);
    git(["commit", "-q", "-m", "base"], source);
    const baseSha = git(["rev-parse", "HEAD"], source);
    const origin = join(root, "origin.git");
    git(["clone", "-q", "--bare", source, origin], root);
    const checkpointShas: string[] = [];
    for (let index = 0; index < (options.checkpoints ?? 0); index++) {
      writeFileSync(join(source, "file.txt"), `checkpoint ${index}\n`);
      git(["commit", "-q", "-am", `checkpoint ${index}`], source);
      const sha = git(["rev-parse", "HEAD"], source);
      git(
        ["bundle", "create", "-q", join(root, `checkpoint-${sha}.bundle`), `${baseSha}..HEAD`],
        source,
      );
      checkpointShas.push(sha);
    }
    writeFileSync(join(source, "file.txt"), "candidate\n");
    if (options.bigFile) writeFileSync(join(source, "noise.bin"), randomBytes(1_200_000));
    git(["add", "."], source);
    git(["commit", "-q", "-m", "candidate"], source);
    const candidateSha = git(["rev-parse", "HEAD"], source);
    git(["bundle", "create", "-q", join(root, "candidate.bundle"), `${baseSha}..HEAD`], source);

    const now = Date.now();
    const repository = {
      owner: "fixture",
      repo: "repository",
      remoteUrl: "https://github.com/fixture/repository.git",
      baseSha,
    };
    await store.bindWorkItemRepository(db, base.itemId, repository);
    const assignFor = async (generation: number) => {
      const command: Extract<RunnerCommand, { type: "run" }> = {
        id: ws.workspaceId(),
        type: "run",
        runnerId: base.runnerId,
        workspaceId: base.workspaceId,
        runId: base.runId,
        itemId: base.itemId,
        generation,
        issuedAt: now,
        expiresAt: now + 300_000,
        repository,
        profile: { agent: "claude", model: "scripted" },
        prompt: "Fix",
      };
      await work.assign(command);
      // The runner sees the account Paws bound; the store needs no binding row for this proof.
      return options.account ? { ...command, account: options.account } : command;
    };
    const command = await assignFor(1);
    const spool = {
      root: join(root, "spool"),
      runnerUid: process.getuid!(),
      agentGid: process.getgid!(),
    };
    const results = {
      root: join(root, "results"),
      agentUid: process.getuid!(),
      resultsGid: process.getgid!(),
    };
    for (const directory of [spool.root, results.root]) {
      mkdirSync(directory);
      chmodSync(directory, directory === results.root ? 0o770 : 0o750);
    }
    const paired = {
      phase: "paired" as const,
      runnerId: base.runnerId,
      workspaceId: base.workspaceId,
      fingerprint: "fixture",
      expiresAt: now + 3_600_000,
    };
    let pending: RunnerCommand[] = [command];
    let execution = "";
    let current = 0;
    const order: string[] = [];
    const posted: RunnerResult[] = [];
    const errors: string[] = [];
    const faults = { dropChunkAt: -1, loseFinish: false, crashBeforePush: false, crashed: false };
    const hang = () => new Promise<never>(() => {});
    const wire = { finish404: 0, loseFinish: 0 };
    let alive = true;
    const transport = options.https ? await httpsBundles(base.runnerId, order, wire) : undefined;
    const coordinator = options.coordinator ?? "bundles";
    const access = (token: string) => ({ runnerId: base.runnerId, runId: base.runId, token });
    const asRunner = async <T>(operation: () => Promise<T>) => {
      try {
        return await operation();
      } catch (error) {
        if (error instanceof RunnerRequestError) throw error;
        throw new RunnerRequestError(
          error instanceof RunFileStorageError ? 503 : runnerFailureStatus(error),
        );
      }
    };
    async function open() {
      const instance = ++current;
      const gate = async () => {
        if (instance !== current) await hang();
      };
      const runtime = await openRunnerRuntime({
        root,
        spool,
        results,
        repositoryRoot: join(root, "repositories"),
        home: root,
        now: () => now,
        stopWaitMs: 10,
        onError: (error) => {
          if (instance === current) errors.push(error.message);
        },
        async networkGit(input) {
          await gate();
          if (input.operation === "clone")
            git(["clone", "-q", "--bare", origin, input.dest!], input.cwd);
          else if (input.operation === "fetch")
            git(["fetch", "-q", origin, "+refs/heads/*:refs/heads/*"], input.dest!);
          else if (input.operation === "push") {
            const target = input.refspec!.split(":")[1]!;
            if (target.startsWith("refs/heads/paws/fixture") && faults.crashBeforePush) {
              faults.crashBeforePush = false;
              faults.crashed = true;
              current++;
              throw new Error("runner process killed");
            }
            git(["push", "-q", "-f", origin, input.refspec!], input.cwd);
            order.push(`push ${target}`);
          }
        },
        broker: {
          async start(id) {
            await gate();
            execution = id;
            const directory = join(results.root, id);
            mkdirSync(directory);
            chmodSync(directory, 0o750);
            writeFileSync(join(directory, "events.jsonl"), "");
            chmodSync(join(directory, "events.jsonl"), 0o640);
            return { alreadyAdmitted: false };
          },
          async stop() {},
          alive: () => alive,
        },
        daemon: {
          status: () => paired,
          async heartbeat() {
            await gate();
            return {
              leases: [{ runId: base.runId, generation: 1, expiresAt: now + 60_000 }],
              fenced: [],
            };
          },
          async pollCommands() {
            await gate();
            return { commands: pending, rejected: [], deniedRepositories: [] };
          },
          pendingCommands: () => pending,
          async acknowledgeCommand(id) {
            await gate();
            pending = pending.filter((entry) => entry.id !== id);
          },
          async issueRunGrant(runId, request) {
            await gate();
            const grant = await asRunner(() =>
              work.issueGrant({ runnerId: base.runnerId, runId, ...request }),
            );
            return { token: grant.token, expiresAt: grant.expiresAt };
          },
          async sendEvent(delivery) {
            await gate();
            order.push(`event ${delivery.event.type}`);
            return { duplicate: false };
          },
          async answers() {
            await gate();
            return { answers: [] };
          },
          async postResult(_runId, _generation, result) {
            await gate();
            order.push("result");
            posted.push(result);
            return { duplicate: false };
          },
          async repositoryCredential(_runId, _generation, level) {
            await gate();
            return {
              token: "fixture-token",
              expiresAt: now + 3_600_000,
              remoteUrl: repository.remoteUrl,
              branch: level === "write" ? "paws/fixture" : null,
            };
          },
          async renewCertificate() {
            return paired;
          },
          async uploadArtifact() {
            return { ok: true };
          },
          async uploadTranscript(_runId, chunk) {
            await gate();
            return {
              offset: chunk.offset + Buffer.from(chunk.data, "base64").length,
              duplicate: false,
            };
          },
          async finishTranscript() {
            await gate();
            return { uri: "transcript" };
          },
          async uploadBundle(runId, chunk, token) {
            await gate();
            if (transport) return transport.uploadBundle(runId, chunk, token);
            if (coordinator === "absent") throw new RunnerRequestError(404);
            if (chunk.offset === faults.dropChunkAt) {
              faults.dropChunkAt = -1;
              throw new Error("connection reset");
            }
            const receipt = await asRunner(() => bundleStore.upload(access(token), chunk));
            order.push(`chunk ${chunk.kind} ${chunk.sequence} ${chunk.offset}`);
            return receipt;
          },
          async finishBundle(runId, finish, token) {
            await gate();
            if (transport) return transport.finishBundle(runId, finish, token);
            if (coordinator === "absent") throw new RunnerRequestError(404);
            const receipt = await asRunner(() => bundleStore.finish(access(token), finish));
            order.push(`ready ${finish.kind} ${finish.sequence}`);
            if (faults.loseFinish) {
              faults.loseFinish = false;
              throw new Error("socket hang up");
            }
            return receipt;
          },
        },
      });
      stopped.push(() => runtime.stop());
      return runtime;
    }
    let runtime = await open();
    const tick = () => runtime.tick().catch(() => {});
    await waitFor(async () => {
      await tick();
      return runtime.status().active?.phase === "running";
    });
    const directory = join(results.root, execution);
    const place = (from: string, name: string) => {
      copyFileSync(from, join(directory, name));
      chmodSync(join(directory, name), 0o640);
    };
    place(join(root, "candidate.bundle"), "candidate.bundle");
    for (const sha of checkpointShas) {
      place(join(root, `checkpoint-${sha}.bundle`), `checkpoint-${sha}.bundle`);
      appendFileSync(
        join(directory, "events.jsonl"),
        `${JSON.stringify({ type: "checkpoint", reason: "interval", sha })}\n`,
      );
    }
    return {
      ...base,
      baseSha,
      candidateSha,
      checkpointShas,
      command,
      order,
      posted,
      errors,
      faults,
      wire,
      tick,
      stall() {
        alive = false;
      },
      assignFor,
      finish() {
        const path = join(directory, "result.json");
        writeFileSync(
          path,
          JSON.stringify({
            executionId: execution,
            commandId: command.id,
            run: METADATA,
            candidateSha,
          }),
        );
        chmodSync(path, 0o640);
      },
      async restart() {
        runtime = await open();
      },
      remoteBranch: () => git(["rev-parse", "refs/heads/paws/fixture"], origin),
      receipts: () =>
        db.run((q) =>
          q.all(
            q.orm.select().from(q.t.runBundle).orderBy(q.t.runBundle.kind, q.t.runBundle.sequence),
          ),
        ),
    };
  }

  async function until(f: { tick: () => Promise<void> }, done: () => boolean | Promise<boolean>) {
    await waitFor(async () => {
      await f.tick();
      return done();
    });
  }

  test("a dropped chunk, a lost receipt and a crash before the push replay into one receipt", async () => {
    const f = await fixture({ bigFile: true });
    f.faults.dropChunkAt = 524_288;
    f.faults.loseFinish = true;
    f.faults.crashBeforePush = true;
    f.finish();
    await until(f, () => f.faults.crashed);
    expect(f.order).not.toContain("push refs/heads/paws/fixture");
    expect(f.posted).toEqual([]);
    await f.restart();
    await until(f, () => f.posted.length > 0);

    const receipts = await f.receipts();
    expect(receipts).toHaveLength(1);
    const [receipt] = receipts;
    expect(receipt).toMatchObject({
      kind: "candidate",
      sequence: 0,
      generation: 1,
      status: "ready",
      commandId: f.command.id,
      baseSha: f.baseSha,
      candidateSha: f.candidateSha,
      expectedHead: null,
    });
    expect(receipt!.sizeBytes).toBeGreaterThan(2 * 524_288);
    expect(receipt!.outcome).toEqual({
      ...METADATA,
      executionId: f.posted[0]!.executionId,
      commandId: f.command.id,
    });
    expect(f.posted[0]).toMatchObject({ ...METADATA, candidateSha: f.candidateSha });
    expect(f.remoteBranch()).toBe(f.candidateSha);
    const stored = Buffer.concat(await Array.fromAsync(bundleStore.read(receipt!)));
    expect(stored.length).toBe(receipt!.sizeBytes);
    const ready = f.order.indexOf("ready candidate 0");
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(f.order.indexOf("push refs/heads/paws/fixture")).toBeGreaterThan(ready);
    expect(f.order.filter((line) => line === "ready candidate 0").length).toBe(3);
  }, 60_000);

  test("over HTTPS, a 404 finish after Paws took the chunks and a lost receipt both hold the push", async () => {
    const account = { accountId: "account-1", bindingId: "binding-1" };
    const f = await fixture({ https: true, account });
    f.wire.finish404 = 1;
    f.wire.loseFinish = 1;
    f.finish();
    await until(f, () => f.posted.length > 0);

    const push = f.order.indexOf("push refs/heads/paws/fixture");
    expect(f.order.indexOf("finish 404")).toBeGreaterThanOrEqual(0);
    expect(f.order.slice(0, push).filter((line) => line === "ready candidate 0")).toHaveLength(2);
    expect(f.order.filter((line) => line.startsWith("push refs/heads/"))).toHaveLength(1);
    const [receipt, ...others] = await f.receipts();
    expect(others).toEqual([]);
    expect(receipt).toMatchObject({ status: "ready", candidateSha: f.candidateSha });
    const { candidateSha: _sha, ...outcome } = f.posted[0]!;
    expect(outcome.account).toEqual(account);
    expect(receipt!.outcome).toEqual(outcome);
    expect(f.remoteBranch()).toBe(f.candidateSha);
  }, 60_000);

  test("a stalled worker's pending checkpoint reaches Paws before the failure result pushes it", async () => {
    const f = await fixture({ checkpoints: 1 });
    f.stall();
    await f.restart();
    await until(f, () => f.posted.length > 0);

    const [checkpoint] = f.checkpointShas;
    expect(f.posted[0]).toMatchObject({
      failureReason: "worker_stalled",
      candidateSha: checkpoint,
    });
    const ready = f.order.findIndex((line) => line.startsWith("ready checkpoint "));
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(f.order.indexOf("push refs/heads/paws/fixture")).toBeGreaterThan(ready);
    expect(await f.receipts()).toEqual([
      expect.objectContaining({ kind: "checkpoint", status: "ready", candidateSha: checkpoint }),
    ]);
  }, 60_000);

  test("checkpoints reach Paws with increasing sequences before their events and pushes", async () => {
    const f = await fixture({ checkpoints: 2 });
    f.finish();
    await until(f, () => f.posted.length > 0);
    const receipts = await f.receipts();
    const checkpoints = receipts.filter((row) => row.kind === "checkpoint");
    expect(checkpoints.map((row) => row.candidateSha)).toEqual(f.checkpointShas);
    expect(checkpoints.every((row) => row.status === "ready" && row.outcome === null)).toBe(true);
    const [first, second] = checkpoints.map((row) => row.sequence);
    expect(second!).toBeGreaterThan(first!);
    const events = f.order.filter((line) => line === "event checkpoint");
    expect(events).toHaveLength(2);
    let at = 0;
    for (const sequence of [first, second]) {
      const ready = f.order.indexOf(`ready checkpoint ${sequence}`, at);
      const push = f.order.findIndex(
        (line, index) => index > ready && line.startsWith("push refs/paws/checkpoints/"),
      );
      const event = f.order.indexOf("event checkpoint", ready);
      expect(ready).toBeGreaterThanOrEqual(at);
      expect(push).toBeGreaterThan(ready);
      expect(event).toBeGreaterThan(push);
      at = event;
    }
    expect(receipts.filter((row) => row.status === "ready")).toHaveLength(3);
  }, 60_000);

  test("a superseded generation cannot hand off or publish, and the newer receipt stands", async () => {
    const f = await fixture();
    await work.finish(f.runId, 1);
    const next = await f.assignFor(2);
    const { token } = await work.issueGrant({
      ...{ runnerId: f.runnerId, runId: f.runId, commandId: next.id, generation: 2 },
    });
    const newer = { runnerId: f.runnerId, runId: f.runId, token };
    const bytes = Buffer.from("newer checkpoint");
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const address = { generation: 2, kind: "candidate" as const, sequence: 0 };
    await bundleStore.upload(newer, {
      ...address,
      offset: 0,
      sha256,
      data: bytes.toString("base64"),
    });
    const outcome = { ...METADATA, executionId: "01J00000000000000000000000", commandId: next.id };
    const before = await bundleStore.finish(newer, {
      ...{ ...address, sizeBytes: bytes.length, sha256, baseSha: f.baseSha },
      ...{ candidateSha: "b".repeat(40), expectedHead: null, outcome },
    });
    f.finish();
    await until(
      f,
      () => f.errors.some((message) => /HTTP 40\d/.test(message)) || f.posted.length > 0,
    );
    for (let index = 0; index < 5; index++) await f.tick();
    expect(f.posted).toEqual([]);
    expect(f.order.some((line) => line.startsWith("push"))).toBe(false);
    const receipts = await f.receipts();
    expect(receipts.filter((row) => row.status === "ready")).toEqual([
      expect.objectContaining({ id: before.id, generation: 2, readyAt: before.readyAt }),
    ]);
  }, 60_000);

  test("a Paws without bundle storage still gets the push and the result", async () => {
    const f = await fixture({ coordinator: "absent", checkpoints: 1 });
    f.finish();
    await until(f, () => f.posted.length > 0);
    expect(f.posted[0]).toMatchObject({ ...METADATA, candidateSha: f.candidateSha });
    expect(f.remoteBranch()).toBe(f.candidateSha);
    expect(await f.receipts()).toEqual([]);
    expect(f.order).toContain("event checkpoint");
  }, 60_000);
});
