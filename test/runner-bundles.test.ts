import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  beginImplementRun,
  bindLinearSessionTask,
  bindWorkItemRepository,
  consumeWorkspaceBootstrap,
  insertQueuedItem,
  putWorkspaceUser,
  recordLinearInstallation,
  type Db,
} from "../src/db";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  RUN_BUNDLE_CHUNK_BYTES,
  type RunBundleFinish,
  type RunBundleKind,
} from "../src/runner-protocol";
import {
  createLocalRunBundleObjects,
  createRunBundles,
  createRunBundlesHttp,
  RUN_BUNDLE_RESERVATION_MS,
  RunBundleConflictError,
  RunBundleLimitError,
  type RunBundleObjects,
  type RunBundles,
} from "../src/runner-bundles";
import { createFakeRunFileObjects, RunFileStorageError } from "../src/run-files";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import {
  issueWorkspaceBootstrap,
  workspaceId,
  workspaceTokenHash,
  type WorkspacePrincipal,
} from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const BASE = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const repository = {
  owner: "fixture",
  repo: "repository",
  remoteUrl: "https://github.com/fixture/repository.git",
  baseSha: BASE,
};
type Access = {
  runnerId: string;
  runId: string;
  token: string;
  commandId: string;
  generation: number;
};

function chunk(
  access: Access,
  kind: RunBundleKind,
  sequence: number,
  offset: number,
  bytes: Uint8Array,
) {
  const data = Buffer.from(bytes).toString("base64");
  return { generation: access.generation, kind, sequence, offset, sha256: sha(bytes), data };
}

function finishFor(
  access: Access,
  kind: RunBundleKind,
  sequence: number,
  bytes: Uint8Array,
  candidateSha = CANDIDATE,
): RunBundleFinish {
  return {
    generation: access.generation,
    kind,
    sequence,
    sizeBytes: bytes.length,
    sha256: sha(bytes),
    baseSha: BASE,
    candidateSha,
    expectedHead: null,
    outcome:
      kind === "candidate"
        ? {
            executionId: "01J00000000000000000000000",
            commandId: access.commandId,
            role: "implementer",
            stopReason: "end_turn",
            timedOut: false,
            cancelled: false,
            authRequired: false,
            agentExited: false,
            sessionId: "session-1",
          }
        : null,
  };
}

const parts = (bytes: Uint8Array) => {
  const out: [number, Uint8Array][] = [];
  for (let offset = 0; offset < bytes.length; offset += RUN_BUNDLE_CHUNK_BYTES)
    out.push([offset, bytes.subarray(offset, offset + RUN_BUNDLE_CHUNK_BYTES)]);
  return out;
};

async function store(
  bundles: RunBundles,
  access: Access,
  kind: RunBundleKind,
  sequence: number,
  bytes: Uint8Array,
) {
  for (const [offset, part] of parts(bytes))
    await bundles.upload(access, chunk(access, kind, sequence, offset, part));
  return bundles.finish(access, finishFor(access, kind, sequence, bytes));
}

async function collect(chunks: AsyncIterable<Uint8Array>) {
  const out: Uint8Array[] = [];
  for await (const part of chunks) out.push(part);
  return Buffer.concat(out);
}

function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd },
    },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const MARKER = Buffer.from("PLAINTEXT_BUNDLE_MARKER_91d2");
const big = Buffer.concat([MARKER, randomBytes(RUN_BUNDLE_CHUNK_BYTES * 2 - MARKER.length + 99)]);

describe("run bundles", () => {
  let root: string;
  let db: Db;
  let close: () => Promise<void>;
  let clock: number;
  const now = () => clock;
  let workspaces: string[];
  let enroll: (name: string, workspace?: number) => Promise<string>;
  const workFor = () =>
    createRunnerWork({
      store: db,
      keyId: "fixture",
      privateKey: generateKeyPairSync("ed25519").privateKey,
      eventKey: Buffer.alloc(32, 7),
      now,
    });
  let work: RunnerWork;
  let objects: ReturnType<typeof createFakeRunFileObjects>;
  let key: Buffer;
  beforeEach(async () => {
    root = tempHome();
    ({ db, close } = await tempStore());
    clock = Date.now();
    const principals: WorkspacePrincipal[] = [];
    for (const org of ["bundle-org", "other-org"]) {
      const userId = await putWorkspaceUser(db, {
        id: workspaceId(),
        linearUserId: org,
        name: org,
        email: `${org}@example.invalid`,
      });
      const bootstrap = await issueWorkspaceBootstrap(db, org, clock);
      const tokenHash = workspaceTokenHash(bootstrap);
      const { id } = await consumeWorkspaceBootstrap(db, {
        id: workspaceId(),
        organizationId: org,
        name: org,
        userId,
        tokenHash,
        now: clock,
      });
      principals.push({
        workspaceId: id,
        userId,
        role: "admin" as const,
        authenticatedAt: clock,
        teamIds: [],
      });
    }
    workspaces = principals.map((principal) => principal.workspaceId);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspaces[0]!, repository: "fixture/repository", teamId: "team" }),
    );
    const authority = await initializeRunnerAuthority(join(root, "issuer"));
    const control = createRunnerControl({ store: db, authority, disconnect() {}, now });
    enroll = async (name, workspace = 0) => {
      const pending = { name, csr: (await createRunnerKey(join(root, name))).csr };
      const { token } = await control.createEnrollment(principals[workspace]!, pending);
      const { runnerId } = await control.enroll({ ...pending, token });
      await seed(db, (q) =>
        q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
      );
      return runnerId;
    };
    work = workFor();
    objects = createFakeRunFileObjects();
    key = randomBytes(32);
  });
  afterEach(async () => {
    await close();
    rmSync(root, { recursive: true, force: true });
  });

  async function startRun(name: string) {
    const item = await insertQueuedItem(db, { id: `${name}-item`, now: clock, sessionKey: name });
    const { run } = await beginImplementRun(db, item.id, clock);
    await recordLinearInstallation(db, {
      organizationId: "bundle-org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId: name,
      teamId: "team",
      observedAtMs: clock,
    });
    await bindLinearSessionTask(db, name, item.delegationId, { actorId: "bundle-org" });
    await bindWorkItemRepository(db, item.id, repository);
    return { itemId: item.id, runId: run.id };
  }
  async function assign(
    run: { itemId: string; runId: string },
    runnerId: string,
    generation: number,
  ) {
    const commandId = workspaceId();
    await work.assign({
      id: commandId,
      runnerId,
      workspaceId: workspaces[0]!,
      issuedAt: clock,
      expiresAt: clock + 300_000,
      runId: run.runId,
      itemId: run.itemId,
      generation,
      repository,
      profile: { agent: "claude", model: "scripted" },
      type: "run",
      prompt: "Produce the fixture.",
    });
    const { token } = await work.issueGrant({ runnerId, runId: run.runId, commandId, generation });
    return { runnerId, runId: run.runId, token, commandId, generation };
  }
  async function cancel(access: Access) {
    await work.enqueue({
      id: workspaceId(),
      runnerId: access.runnerId,
      workspaceId: workspaces[0]!,
      issuedAt: clock,
      expiresAt: clock + 60_000,
      type: "cancel",
      runId: access.runId,
      generation: access.generation,
    });
  }
  async function setItemState(state: string, itemId: string) {
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, itemId)),
    );
  }
  const bundleCount = async () =>
    (await db.run((q) => q.all(q.orm.select({ id: q.t.runBundle.id }).from(q.t.runBundle)))).length;
  /**
   * Objects that run `before` ahead of a write and `after` once it lands, fail a write while
   * `fail()` is true, or fail a delete for names `failDelete` accepts.
   */
  function objectsWith(hooks: {
    before?: () => Promise<void>;
    after?: () => Promise<void>;
    fail?: () => boolean;
    failDelete?: (name: string) => boolean;
  }): RunBundleObjects {
    return {
      async write(name, bytes) {
        if (hooks.fail?.()) throw new Error("bucket unavailable");
        const before = hooks.before;
        hooks.before = undefined;
        await before?.();
        await objects.write(name, bytes);
        const after = hooks.after;
        hooks.after = undefined;
        await after?.();
      },
      read: (name) => objects.read(name),
      async delete(name) {
        if (hooks.failDelete?.(name)) throw new Error("bucket unavailable");
        await objects.delete(name);
      },
    };
  }

  test("another process rebuilds the candidate from the receipt and the base alone", async () => {
    const repo = join(root, "origin");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "base");
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "switch", "-q", "-c", "paws/item");
    writeFileSync(join(repo, "feature.txt"), "candidate\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "candidate");
    const candidate = git(repo, "rev-parse", "HEAD");
    git(repo, "bundle", "create", "-q", join(root, "candidate.bundle"), `${base}..paws/item`);
    const bytes = readFileSync(join(root, "candidate.bundle"));

    const shared = join(root, "shared-objects");
    const runnerA = await enroll("a");
    const run = await startRun("rebuild");
    const access = await assign(run, runnerA, 1);
    const http = createRunBundlesHttp(
      createRunBundles({ db, work, objects: createLocalRunBundleObjects(shared), key }),
    );
    const post = (action: string, body: unknown) =>
      http(
        new Request(`https://paws.invalid/v1/runs/${run.runId}/bundles/${action}`, {
          method: "POST",
          headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        runnerA,
      );
    expect((await post("chunks", chunk(access, "candidate", 0, 0, bytes)))!.status).toBe(200);
    const finish = {
      ...finishFor(access, "candidate", 0, bytes, candidate),
      baseSha: base,
      expectedHead: base,
    };
    const finished = await post("finish", finish);
    expect(finished!.status).toBe(200);
    const { id } = (await finished!.json()) as { id: string };
    expect((await post("finish", { ...finish, sha256: sha(MARKER) }))!.status).toBe(422);
    // A malformed request is 400, not the 403 of a revoked grant.
    expect(
      (await post("chunks", { ...chunk(access, "candidate", 0, 0, bytes), offset: 7 }))!.status,
    ).toBe(400);
    expect((await post("finish", { ...finish, sha256: "nope" }))!.status).toBe(400);

    // A job payload carries only the bundle id; the reader has its own RunnerWork and no grant.
    const reader = createRunBundles({
      db,
      work: workFor(),
      objects: createLocalRunBundleObjects(shared),
      key,
    });
    const receipt = await reader.receipt(id, workspaces[0]!);
    expect(receipt).toMatchObject({
      repository: "fixture/repository",
      runId: run.runId,
      commandId: access.commandId,
      generation: 1,
      kind: "candidate",
      sequence: 0,
      sizeBytes: bytes.length,
      sha256: sha(bytes),
      baseSha: base,
      candidateSha: candidate,
      expectedHead: base,
      outcome: { stopReason: "end_turn", commandId: access.commandId },
    });
    expect(JSON.stringify(receipt)).not.toContain(access.token);
    expect(JSON.stringify(receipt)).not.toContain(root);
    expect(await reader.receipt(id, workspaces[1]!)).toBeNull();
    await expect(collect(reader.read({ id, workspaceId: workspaces[1]! }))).rejects.toThrow();

    const replacement = join(root, "replacement");
    mkdirSync(replacement);
    git(replacement, "init", "-q", "-b", "main");
    git(replacement, "fetch", "-q", repo, "main");
    writeFileSync(join(root, "restored.bundle"), await collect(reader.read(receipt!)));
    git(replacement, "bundle", "unbundle", join(root, "restored.bundle"));
    git(replacement, "merge-base", "--is-ancestor", receipt!.baseSha, receipt!.candidateSha);
    expect(git(replacement, "show", `${receipt!.candidateSha}:feature.txt`)).toBe("candidate");
  });

  test("an interrupted upload leaves no ready receipt and identical retries are safe", async () => {
    const run = await startRun("retry");
    const access = await assign(run, await enroll("a"), 1);
    let failNext = false;
    const fail = () => [failNext, (failNext = false)][0]!;
    const bundles = createRunBundles({ db, work, objects: objectsWith({ fail }), key });
    const [first, second, third] = parts(big).map(([offset, part]) =>
      chunk(access, "candidate", 0, offset, part),
    );
    expect(await bundles.upload(access, first!)).toEqual({
      offset: RUN_BUNDLE_CHUNK_BYTES,
      duplicate: false,
    });
    failNext = true;
    await expect(bundles.upload(access, second!)).rejects.toThrow(RunFileStorageError);
    await expect(bundles.finish(access, finishFor(access, "candidate", 0, big))).rejects.toThrow();
    expect(await bundles.latest(run.itemId, "candidate")).toBeNull();

    expect(await bundles.upload(access, first!)).toMatchObject({ duplicate: true });
    expect(await bundles.upload(access, second!)).toMatchObject({ duplicate: false });
    expect(await bundles.upload(access, second!)).toMatchObject({ duplicate: true });
    await bundles.upload(access, third!);
    await expect(
      bundles.finish(access, { ...finishFor(access, "candidate", 0, big), sha256: sha(MARKER) }),
    ).rejects.toThrow(RunBundleConflictError);
    expect(await bundles.latest(run.itemId, "candidate")).toBeNull();

    const receipt = await bundles.finish(access, finishFor(access, "candidate", 0, big));
    expect(await bundles.finish(access, finishFor(access, "candidate", 0, big))).toEqual(receipt);
    expect(await bundles.latest(run.itemId, "candidate")).toEqual(receipt);
    expect(await collect(bundles.read(receipt))).toEqual(big);
    for (const sealed of objects.objects.values())
      expect(Buffer.from(sealed).includes(MARKER)).toBe(false);
    await expect(
      bundles.finish(access, finishFor(access, "candidate", 0, big, "c".repeat(40))),
    ).rejects.toThrow(RunBundleConflictError);
    await expect(bundles.upload(access, chunk(access, "candidate", 0, 0, MARKER))).rejects.toThrow(
      RunBundleConflictError,
    );
  });

  test("refuses another workspace's runner, an expired grant and a superseded generation", async () => {
    const runnerA = await enroll("a");
    const stranger = await enroll("stranger", 1);
    const run = await startRun("fences");
    const access = await assign(run, runnerA, 1);
    const bundles = createRunBundles({ db, work, objects, key });
    const body = chunk(access, "checkpoint", 0, 0, MARKER);
    await expect(bundles.upload({ ...access, runnerId: stranger }, body)).rejects.toThrow();
    clock += 61_000;
    await expect(bundles.upload(access, body)).rejects.toThrow();
    expect(objects.objects.size).toBe(0);

    const { token } = await work.issueGrant({
      runnerId: runnerA,
      runId: run.runId,
      commandId: access.commandId,
      generation: 1,
    });
    const renewed = { ...access, token };
    await bundles.upload(renewed, body);
    await work.finish(run.runId, 1);
    const next = await assign(run, runnerA, 2);
    await expect(
      bundles.finish(renewed, finishFor(renewed, "checkpoint", 0, MARKER)),
    ).rejects.toThrow();
    await expect(bundles.upload(next, body)).rejects.toThrow();
    expect(await bundles.latest(run.itemId, "checkpoint")).toBeNull();
    expect(await store(bundles, next, "checkpoint", 0, MARKER)).toMatchObject({ generation: 2 });
  });

  test("cancellation and prunes reclaim partial uploads but keep the live candidate and checkpoint", async () => {
    const run = await startRun("cancel");
    const access = await assign(run, await enroll("a"), 1);
    const hooks: { after?: () => Promise<void> } = {};
    const bundles = createRunBundles({ db, work, objects: objectsWith(hooks), key, now: now });
    const checkpoint = await store(bundles, access, "checkpoint", 0, MARKER);
    const candidate = await store(bundles, access, "candidate", 0, big.subarray(0, 99));
    const live = objects.objects.size;

    const [[, one], [offset, two]] = parts(big) as [[number, Uint8Array], [number, Uint8Array]];
    await bundles.upload(access, chunk(access, "checkpoint", 1, 0, one));
    hooks.after = async () => {
      await cancel(access);
      expect(await bundles.prune()).toBe(1);
    };
    await expect(
      bundles.upload(access, chunk(access, "checkpoint", 1, offset, two)),
    ).rejects.toThrow();
    // The racing write landed after the prune, so the bundle waits out the write window.
    expect(objects.objects.size).toBe(live + 2);
    await bundles.prune();
    expect(objects.objects.size).toBe(live + 2);
    clock += RUN_BUNDLE_RESERVATION_MS + 1;
    await bundles.prune();
    expect(objects.objects.size).toBe(live);
    expect(await bundleCount()).toBe(2);
    expect(await bundles.latest(run.itemId, "checkpoint")).toEqual(checkpoint);
    expect(await bundles.latest(run.itemId, "candidate")).toEqual(candidate);

    // A failed item can be restarted, so it keeps its bundles; a terminal one releases them.
    await setItemState("failed", run.itemId);
    await bundles.prune();
    expect(await collect(bundles.read(checkpoint))).toEqual(MARKER);
    await setItemState("merged", run.itemId);
    expect(await bundles.prune()).toBe(2);
    clock += RUN_BUNDLE_RESERVATION_MS + 1;
    await bundles.prune();
    expect(objects.objects.size).toBe(0);
    expect(await bundleCount()).toBe(0);
  });
  test("a run is limited in bundles and bytes, and a new candidate or checkpoint supersedes older ones", async () => {
    const run = await startRun("limits");
    const access = await assign(run, await enroll("a"), 1);
    const bundles = createRunBundles({
      db,
      work,
      objects,
      key,
      now,
      limits: { bundles: 2, bytes: 2 * RUN_BUNDLE_CHUNK_BYTES },
    });
    const [[, one], [offset, two]] = parts(big) as [[number, Uint8Array], [number, Uint8Array]];
    await bundles.upload(access, chunk(access, "candidate", 0, 0, one));
    await bundles.upload(access, chunk(access, "checkpoint", 0, 0, MARKER));
    // A third bundle, and bytes past the run's total, are refused without writing anything.
    const written = objects.objects.size;
    await expect(bundles.upload(access, chunk(access, "checkpoint", 1, 0, MARKER))).rejects.toThrow(
      RunBundleLimitError,
    );
    await expect(
      bundles.upload(access, chunk(access, "candidate", 0, offset, two)),
    ).rejects.toThrow(RunBundleLimitError);
    expect(objects.objects.size).toBe(written);
    expect(await bundleCount()).toBe(2);

    const http = createRunBundlesHttp(bundles);
    const limited = await http(
      new Request(`https://paws.invalid/v1/runs/${run.runId}/bundles/chunks`, {
        method: "POST",
        headers: { authorization: `Bearer ${access.token}`, "content-type": "application/json" },
        body: JSON.stringify(chunk(access, "checkpoint", 1, 0, MARKER)),
      }),
      access.runnerId,
    );
    expect(limited!.status).toBe(413);

    // A ready checkpoint replaces the run's earlier one; only the last confirmed one is kept.
    const unlimited = createRunBundles({ db, work, objects, key, now });
    const first = await unlimited.finish(access, finishFor(access, "checkpoint", 0, MARKER));
    clock += 1;
    const second = await store(unlimited, access, "checkpoint", 1, MARKER.subarray(1));
    expect(await unlimited.latest(run.itemId, "checkpoint")).toEqual(second);
    await unlimited.prune();
    expect(await unlimited.receipt(first.id, workspaces[0]!)).toBeNull();
    expect(await unlimited.receipt(second.id, workspaces[0]!)).toEqual(second);
    expect(await collect(unlimited.read(second))).toEqual(MARKER.subarray(1));

    const older = await store(unlimited, access, "candidate", 1, MARKER);
    clock += 1;
    const newer = await store(unlimited, access, "candidate", 2, MARKER.subarray(2));
    expect(await unlimited.latest(run.itemId, "candidate")).toEqual(newer);
    expect(await unlimited.receipt(older.id, workspaces[0]!)).toBeNull();
    expect(await unlimited.receipt(second.id, workspaces[0]!)).toEqual(second);
    await unlimited.prune();
    expect(await collect(unlimited.read(newer))).toEqual(MARKER.subarray(2));
  });

  test("two concurrent requests for the same chunk both succeed", async () => {
    const run = await startRun("concurrent");
    const access = await assign(run, await enroll("a"), 1);
    const hooks: { after?: () => Promise<void> } = {};
    const bundles = createRunBundles({ db, work, objects: objectsWith(hooks), key, now });
    const body = chunk(access, "candidate", 0, 0, MARKER);
    let retry: unknown;
    // The retry reserves and stores the chunk while the first request's write is still landing.
    hooks.after = async () => {
      retry = await bundles.upload(access, body);
    };
    expect(await bundles.upload(access, body)).toEqual({ offset: MARKER.length, duplicate: true });
    expect(retry).toEqual({ offset: MARKER.length, duplicate: false });
    expect(await bundles.finish(access, finishFor(access, "candidate", 0, MARKER))).toMatchObject({
      sizeBytes: MARKER.length,
    });
  });

  test("a prune that cannot delete one bundle still reclaims the others", async () => {
    const run = await startRun("prune");
    const access = await assign(run, await enroll("a"), 1);
    let broken = "";
    const bundles = createRunBundles({
      db,
      work,
      objects: objectsWith({ failDelete: (name) => !!broken && name.includes(broken) }),
      key,
      now,
    });
    const stuck = await store(bundles, access, "candidate", 0, MARKER);
    await store(bundles, access, "candidate", 1, MARKER);
    await store(bundles, access, "checkpoint", 0, MARKER);
    broken = stuck.id;
    await setItemState("cancelled", run.itemId);
    expect(await bundles.prune()).toBe(2);
    clock += RUN_BUNDLE_RESERVATION_MS + 1;
    await bundles.prune();
    expect(await bundleCount()).toBe(1);
    expect(objects.objects.size).toBe(1);
    broken = "";
    await bundles.prune();
    expect(await bundleCount()).toBe(0);
    expect(objects.objects.size).toBe(0);
  });

  test("a late finish of an older bundle never discards a newer one", async () => {
    const run = await startRun("ranking");
    const access = await assign(run, await enroll("a"), 1);
    const bundles = createRunBundles({ db, work, objects, key, now });
    await bundles.upload(access, chunk(access, "candidate", 1, 0, MARKER));
    clock += 1;
    const newer = await store(bundles, access, "candidate", 2, MARKER.subarray(2));
    clock += 1;
    const older = await bundles.finish(access, finishFor(access, "candidate", 1, MARKER));
    expect(older.readyAt).toBeGreaterThan(newer.readyAt);
    expect(await bundles.latest(run.itemId, "candidate")).toEqual(newer);
    expect(await bundles.receipt(newer.id, workspaces[0]!)).toEqual(newer);
    expect(await bundles.receipt(older.id, workspaces[0]!)).toBeNull();
    expect(await collect(bundles.read(newer))).toEqual(MARKER.subarray(2));
  });

  test("an abandoned upload stops counting against the run's bundle limit", async () => {
    const run = await startRun("abandoned");
    const access = await assign(run, await enroll("a"), 1);
    const bundles = createRunBundles({
      db,
      work,
      objects,
      key,
      now,
      limits: { bundles: 2, bytes: 4 * RUN_BUNDLE_CHUNK_BYTES },
    });
    await bundles.upload(access, chunk(access, "checkpoint", 0, 0, MARKER));
    await bundles.upload(access, chunk(access, "checkpoint", 1, 0, MARKER));
    const next = chunk(access, "candidate", 0, 0, MARKER);
    await expect(bundles.upload(access, next)).rejects.toThrow(RunBundleLimitError);

    // The first upload reserved nothing for longer than the reservation window.
    await seed(db, (q) =>
      q.orm
        .update(q.t.runBundle)
        .set({ reservedAt: clock - RUN_BUNDLE_RESERVATION_MS - 1 })
        .where(eq(q.t.runBundle.sequence, 0)),
    );
    expect(await bundles.upload(access, next)).toMatchObject({ duplicate: false });
    await expect(
      bundles.finish(access, finishFor(access, "checkpoint", 0, MARKER)),
    ).rejects.toThrow();
    expect(await bundles.finish(access, finishFor(access, "checkpoint", 1, MARKER))).toMatchObject({
      sequence: 1,
    });
    expect(await bundleCount()).toBe(3);
  });

  test("a prune keeps the objects of a bundle a reader is still streaming", async () => {
    const run = await startRun("streaming");
    const access = await assign(run, await enroll("a"), 1);
    const bundles = createRunBundles({ db, work, objects, key, now });
    const old = await store(bundles, access, "checkpoint", 0, big);
    const reading = bundles.read(old)[Symbol.asyncIterator]();
    const first = await reading.next();
    clock += 1;
    await store(bundles, access, "checkpoint", 1, MARKER);
    expect(await bundles.receipt(old.id, workspaces[0]!)).toBeNull();
    await bundles.prune();
    const rest: Uint8Array[] = [first.value as Uint8Array];
    for (let part = await reading.next(); !part.done; part = await reading.next())
      rest.push(part.value);
    expect(Buffer.concat(rest)).toEqual(big);

    clock += RUN_BUNDLE_RESERVATION_MS + 1;
    await bundles.prune();
    expect(await bundleCount()).toBe(1);
    expect(objects.objects.size).toBe(1);
  });

  test("a chunk written after a prune reclaimed its bundle is refused and deleted", async () => {
    const run = await startRun("reclaimed");
    const access = await assign(run, await enroll("a"), 1);
    const hooks: { before?: () => Promise<void> } = {};
    const bundles = createRunBundles({ db, work, objects: objectsWith(hooks), key, now });
    const body = chunk(access, "candidate", 0, 0, MARKER);
    // While the first write is in flight, a prune reclaims its bundle and a retry takes the
    // address with a new bundle.
    hooks.before = async () => {
      await seed(db, (q) =>
        q.orm.update(q.t.runBundle).set({ status: "discarded", reservedAt: 0 }),
      );
      await bundles.prune();
      expect(await bundleCount()).toBe(0);
      expect(await bundles.upload(access, body)).toMatchObject({ duplicate: false });
    };
    await expect(bundles.upload(access, body)).rejects.toThrow();
    expect(objects.objects.size).toBe(1);
    expect(await bundleCount()).toBe(1);
    const receipt = await bundles.finish(access, finishFor(access, "candidate", 0, MARKER));
    expect(await collect(bundles.read(receipt))).toEqual(MARKER);
  });
});
