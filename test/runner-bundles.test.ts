import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as store from "../src/db";
import { isTransient, retryAfterMs } from "../src/core";
import {
  BranchMovedError,
  createFakeRepositoryAccess,
  RepositoryRefusedError,
  RepositoryUnavailableError,
} from "../src/git";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import {
  RUN_BUNDLE_CHUNK_BYTES as CHUNK,
  RUN_BUNDLE_MAX_BYTES,
  type RunBundleKind,
} from "../src/runner-protocol";
import * as bundles from "../src/runner-bundles";
import * as recovery from "../src/runner-backend";
import { createFakeRunFileObjects, RunFileStorageError, sealRunFileChunk } from "../src/run-files";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import * as ws from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";
import { repositoryBinding } from "./repository-binding";

type EditableCommand = { repository: { baseSha: string }; inputFiles?: object[] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const repository = { id: "fixture/repository", baseSha: "a".repeat(40) };
type Access = { runnerId: string; runId: string; token: string; commandId: string };
type At = { access: Access; generation: number; kind: RunBundleKind; sequence: number };
const MARKER = Buffer.from("PLAINTEXT_BUNDLE_MARKER_91d2");
const big = Buffer.concat([MARKER, randomBytes(CHUNK * 2 + 99)]);
const parts = (bytes: Uint8Array) =>
  Array.from({ length: Math.ceil(bytes.length / CHUNK) }, (_, n) => n * CHUNK).map(
    (offset) => [offset, bytes.subarray(offset, offset + CHUNK)] as const,
  );
const chunk = ({ access: _, ...at }: At, offset: number, bytes: Uint8Array) => {
  const data = Buffer.from(bytes).toString("base64");
  return { ...at, offset, sha256: sha(bytes), data };
};
const finishOf = ({ access, ...at }: At, bytes: Uint8Array) => ({
  ...{ ...at, sizeBytes: bytes.length, sha256: sha(bytes), baseSha: repository.baseSha },
  ...{ candidateSha: "b".repeat(40) },
  outcome:
    at.kind === "candidate"
      ? {
          ...{ executionId: "01J00000000000000000000000", commandId: access.commandId },
          ...{ role: "implementer", stopReason: "end_turn", sessionId: "session-1" },
          ...{ timedOut: false, cancelled: false, authRequired: false, agentExited: false },
        }
      : null,
});
async function put(b: bundles.RunBundles, at: At, bytes: Uint8Array) {
  for (const [offset, part] of parts(bytes)) await b.upload(at.access, chunk(at, offset, part));
  return b.finish(at.access, finishOf(at, bytes));
}
const collect = async (chunks: AsyncIterable<Uint8Array>) =>
  Buffer.concat(await Array.fromAsync(chunks));
function sh(cwd: string, script: string) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd };
  const git = "git -c user.name=F -c user.email=f@x.invalid";
  const result = Bun.spawnSync(["sh", "-ec", script.replaceAll("git ", `${git} `)], { cwd, env });
  if (result.exitCode !== 0) throw new Error(`${script}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

describe("run bundles", () => {
  let root: string, db: store.Db, close: () => Promise<void>, clock: number;
  let workspaces: string[], enroll: (name: string, workspace?: number) => Promise<string>;
  let work: RunnerWork, objects: ReturnType<typeof createFakeRunFileObjects>, key: Buffer;
  const now = () => clock;
  const privateKey = generateKeyPairSync("ed25519").privateKey;
  const workFor = () =>
    createRunnerWork({ store: db, keyId: "k", privateKey, eventKey: Buffer.alloc(32, 7), now });
  beforeEach(async () => {
    ({ db, close } = await tempStore());
    root = tempHome();
    clock = Date.now();
    const principals: ws.WorkspacePrincipal[] = [];
    for (const org of ["bundle-org", "other-org"]) {
      const user = { id: ws.workspaceId(), linearUserId: org, name: org, email: `${org}@x.y` };
      const userId = await store.putWorkspaceUser(db, user);
      const tokenHash = ws.workspaceTokenHash(await ws.issueWorkspaceBootstrap(db, org, clock));
      const { id } = await store.consumeWorkspaceBootstrap(db, {
        ...{ id: ws.workspaceId(), organizationId: org, name: org, userId, tokenHash, now: clock },
      });
      principals.push({
        workspaceId: id,
        userId,
        role: "admin",
        authenticatedAt: clock,
        teamIds: [],
      });
    }
    workspaces = principals.map((principal) => principal.workspaceId);
    const repo = { workspaceId: workspaces[0]!, repository: "fixture/repository", teamId: "team" };
    await seed(db, (q) => q.orm.insert(q.t.workspaceRepository).values(repo));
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

  async function start(name: string) {
    const item = await store.insertQueuedItem(db, { id: name, now: clock, sessionKey: name });
    const { run } = await store.beginImplementRun(db, item.id, clock);
    await store.recordLinearInstallation(db, {
      ...{ organizationId: "bundle-org", oauthClientId: "app", appUserId: "app-user" },
      ...{ sessionId: name, teamId: "team", observedAtMs: clock },
    });
    await store.bindLinearSessionTask(db, name, item.delegationId, { actorId: "bundle-org" });
    await store.bindWorkItemRepository(db, item.id, repositoryBinding(repository));
    return { ...(await assign(run.id, item.id, await enroll(name), 1)), itemId: item.id };
  }
  async function assign(runId: string, itemId: string, runnerId: string, generation: number) {
    const id = ws.workspaceId();
    const issued = { issuedAt: clock, expiresAt: clock + 300_000, workspaceId: workspaces[0]! };
    const profile = { agent: "claude" as const, model: "scripted" };
    const run = { runId, itemId, generation, repository, profile, type: "run" as const };
    await work.assign({ id, runnerId, ...issued, ...run, prompt: "Fix" });
    const { token } = await work.issueGrant({ runnerId, runId, commandId: id, generation });
    return { runnerId, runId, token, commandId: id };
  }
  const at = (access: Access, kind: RunBundleKind, sequence = 0, generation = 1): At => ({
    ...{ access, kind, sequence, generation },
  });
  const rows = async () => (await db.run((q) => q.all(q.orm.select().from(q.t.runBundle)))).length;

  test("another process rebuilds the candidate from the receipt and the base alone", async () => {
    sh(root, "git init -q -b main o && cd o && git commit -q --allow-empty -m base");
    const base = sh(join(root, "o"), "git switch -q -c paws/item && git rev-parse main");
    const candidate = sh(
      join(root, "o"),
      "echo candidate > f && git add f && git commit -q -m c && git bundle create -q ../c main..HEAD" +
        " && git rev-parse HEAD",
    );
    const bytes = readFileSync(join(root, "c"));

    const shared = join(root, "shared-objects");
    const access = await start("rebuild");
    const to = at(access, "candidate");
    const objectsOf = () => bundles.createLocalRunBundleObjects(shared);
    const http = bundles.createRunBundlesHttp(
      bundles.createRunBundles({ db, work, objects: objectsOf(), key }),
    );
    const post = async (action: string, body: unknown) => {
      const headers = {
        authorization: `Bearer ${access.token}`,
        "content-type": "application/json",
      };
      const url = `https://paws.invalid/v1/runs/${access.runId}/bundles/${action}`;
      const init = { method: "POST", headers, body: JSON.stringify(body) };
      return (await http(new Request(url, init), access.runnerId))!.json() as Promise<{
        id: string;
      }>;
    };
    await post("chunks", chunk(to, 0, bytes));
    const sealed = { baseSha: base, candidateSha: candidate };
    const { id } = await post("finish", { ...finishOf(to, bytes), ...sealed });

    const reader = bundles.createRunBundles({ db, work: workFor(), objects: objectsOf(), key });
    const receipt = (await reader.receipt(id, workspaces[0]!))!;
    expect(receipt).toMatchObject({
      ...{ ...sealed, repository: "fixture/repository", runId: access.runId, sequence: 0 },
      ...{ commandId: access.commandId, generation: 1, kind: "candidate", sha256: sha(bytes) },
      ...{ sizeBytes: bytes.length, outcome: { stopReason: "end_turn" } },
    });
    expect(JSON.stringify(receipt)).not.toMatch(new RegExp(`${access.token}|${root}`));
    expect(await reader.receipt(id, workspaces[1]!)).toBeNull();
    await expect(collect(reader.read({ id, workspaceId: workspaces[1]! }))).rejects.toThrow();

    writeFileSync(join(root, "restored"), await collect(reader.read(receipt)));
    sh(root, "git init -q -b main r && cd r && git fetch -q ../o main");
    sh(join(root, "r"), "git bundle unbundle ../restored");
    sh(join(root, "r"), `git merge-base --is-ancestor ${receipt.baseSha} ${receipt.candidateSha}`);
    expect(sh(join(root, "r"), `git show ${receipt.candidateSha}:f`)).toBe("candidate");
  });

  test("an interrupted upload leaves no ready receipt and only identical retries pass", async () => {
    const access = await start("retry");
    const to = at(access, "candidate");
    let failNext = false;
    const write = async (name: string, bytes: Uint8Array) => {
      if ([failNext, (failNext = false)][0]) throw new Error("bucket unavailable");
      await objects.write(name, bytes);
    };
    const b = bundles.createRunBundles({ db, work, objects: { ...objects, write }, key });
    const [first, second, third] = parts(big).map(([offset, part]) => chunk(to, offset, part));
    expect(await b.upload(access, first!)).toEqual({ offset: CHUNK, duplicate: false });
    failNext = true;
    await expect(b.upload(access, second!)).rejects.toThrow(RunFileStorageError);
    await expect(b.finish(access, finishOf(to, big))).rejects.toThrow();

    expect(await b.upload(access, first!)).toMatchObject({ duplicate: true });
    expect(await b.upload(access, second!)).toMatchObject({ duplicate: false });
    expect(await b.upload(access, second!)).toMatchObject({ duplicate: true });
    await b.upload(access, third!);
    const wrong = { ...finishOf(to, big), sha256: sha(MARKER) };
    await expect(b.finish(access, wrong)).rejects.toThrow(bundles.RunBundleConflictError);

    const receipt = await b.finish(access, finishOf(to, big));
    expect(await b.finish(access, finishOf(to, big))).toEqual(receipt);
    expect(await collect(b.read(receipt))).toEqual(big);
    expect([...objects.objects.values()].some((o) => Buffer.from(o).includes(MARKER))).toBe(false);
    const changed = { ...finishOf(to, big), candidateSha: "c".repeat(40) };
    await expect(b.finish(access, changed)).rejects.toThrow(bundles.RunBundleConflictError);
    const rewrite = chunk(to, 0, MARKER);
    await expect(b.upload(access, rewrite)).rejects.toThrow(bundles.RunBundleConflictError);
  });

  test("refuses another workspace's runner, an expired grant and a superseded generation", async () => {
    const stranger = await enroll("stranger", 1);
    const access = await start("fences");
    const b = bundles.createRunBundles({ db, work, objects, key });
    const body = chunk(at(access, "checkpoint"), 0, MARKER);
    await expect(b.upload({ ...access, runnerId: stranger }, body)).rejects.toThrow();
    clock += 61_000;
    await expect(b.upload(access, body)).rejects.toThrow();
    expect(objects.objects.size).toBe(0);

    const renewed = { ...access, ...(await work.issueGrant({ ...access, generation: 1 })) };
    await b.upload(renewed, body);
    await work.finish(access.runId, 1);
    const next = await assign(access.runId, access.itemId, access.runnerId, 2);
    await expect(b.finish(renewed, finishOf(at(renewed, "checkpoint"), MARKER))).rejects.toThrow();
    expect(await put(b, at(next, "checkpoint", 0, 2), MARKER)).toMatchObject({ generation: 2 });
  });

  test("commits past the size limit are refused with the limit in the message", async () => {
    const access = await start("oversized");
    const b = bundles.createRunBundles({ db, work, objects, key });
    const past = chunk(at(access, "candidate"), RUN_BUNDLE_MAX_BYTES, MARKER);
    await expect(b.upload(access, past)).rejects.toThrow("larger than the 1 GiB that Paws takes");
    expect(objects.objects.size).toBe(0);
  });

  test("seals a 512 MiB bundle at 500 ms per read past the grant, and a retry joins the read-back", async () => {
    const access = await start("slow");
    const to = at(access, "checkpoint");
    const part = randomBytes(CHUNK);
    const size = 1024 * CHUNK;
    let reads = 0,
      finished = 0,
      inFlight = 0,
      most = 0,
      release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = async (name: string) => {
      const [id, offset] = name.split("/").slice(-2) as [string, string];
      reads += 1;
      most = Math.max(most, ++inFlight);
      if (reads > 900) await held;
      if (++finished % 8 === 0) clock += 500;
      inFlight -= 1;
      const binding = { runId: id, generation: 1, offset: Number(offset), sha256: "" };
      return sealRunFileChunk(key, binding, part);
    };
    let authorized = 0;
    const counted: RunnerWork = {
      ...work,
      *authorizeSteps(q, input) {
        const result = yield* work.authorizeSteps(q, input);
        authorized += 1;
        return result;
      },
    };
    const b = bundles.createRunBundles({
      db,
      work: counted,
      objects: { ...objects, read },
      key,
      now,
    });
    await b.upload(access, chunk(to, 0, part));
    await seed(db, (q) => q.orm.update(q.t.runBundle).set({ sizeBytes: size, storedBytes: size }));
    const digest = createHash("sha256");
    for (let n = 0; n < 1024; n++) digest.update(part);
    const done = { ...finishOf(to, part), sizeBytes: size, sha256: digest.digest("hex") };
    const started = clock;

    const first = b.finish(access, done);
    await waitFor(() => reads > 900);
    const retried = b.finish(access, done);
    await waitFor(() => authorized === 4);
    release();
    const receipt = await first;
    expect(await retried).toEqual(receipt);
    expect(receipt).toMatchObject({ sizeBytes: size, sha256: done.sha256, generation: 1 });
    expect({ reads, most }).toEqual({ reads: 1024, most: 8 });
    expect(clock - started).toBeGreaterThanOrEqual(64_000);
    await expect(b.upload(access, chunk(to, 0, part))).rejects.toThrow();
    expect(await b.latest(access.itemId, workspaces[0]!, "checkpoint")).toEqual(receipt);
  });

  test("a generation superseded during the read-back cannot seal", async () => {
    const access = await start("superseded");
    let release = () => {},
      reads = 0;
    const held = new Promise<void>((resolve) => (release = resolve));
    const read = async (name: string) => {
      reads += 1;
      await held;
      return objects.read(name);
    };
    const b = bundles.createRunBundles({ db, work, objects: { ...objects, read }, key, now });
    const to = at(access, "checkpoint");
    for (const [offset, part] of parts(big)) await b.upload(access, chunk(to, offset, part));
    const sealing = b.finish(access, finishOf(to, big));
    sealing.catch(() => {});
    await waitFor(() => reads === 3);
    await work.finish(access.runId, 1);
    await assign(access.runId, access.itemId, access.runnerId, 2);
    release();
    await expect(sealing).rejects.toThrow();
    expect(await b.latest(access.itemId, workspaces[0]!, "checkpoint")).toBeNull();
  });

  test("latest orders ready bundles by generation and sequence, not by when they sealed", async () => {
    const access = await start("latest");
    const b = bundles.createRunBundles({ db, work, objects, key, now });
    const later = await put(b, at(access, "checkpoint", 1), MARKER);
    clock += 1_000;
    await put(b, at(access, "checkpoint", 0), big.subarray(0, 99));
    expect(await b.latest(access.itemId, workspaces[0]!, "checkpoint")).toEqual(later);
    expect(await b.latest(access.itemId, workspaces[1]!, "checkpoint")).toBeNull();
    expect(await b.latest(access.itemId, workspaces[0]!, "candidate")).toBeNull();
    await work.finish(access.runId, 1);
    const next = await assign(access.runId, access.itemId, access.runnerId, 2);
    const second = await put(b, at(next, "checkpoint", 0, 2), MARKER);
    expect(await b.latest(access.itemId, workspaces[0]!, "checkpoint")).toEqual(second);
  });

  test("a commit's checkpoint is found past a newer one, and tampered bytes are corrupt, not an outage", async () => {
    const access = await start("by-commit");
    const b = bundles.createRunBundles({ db, work, objects, key, now });
    const finish = (sequence: number, candidateSha: string, bytes: Uint8Array) =>
      put(b, at(access, "checkpoint", sequence), bytes).then(async (first) => {
        await seed(db, (q) =>
          q.orm.update(q.t.runBundle).set({ candidateSha }).where(eq(q.t.runBundle.id, first.id)),
        );
        return { ...first, candidateSha };
      });
    const recorded = await finish(0, "a".repeat(40), MARKER);
    const unrecorded = await finish(1, "c".repeat(40), big.subarray(0, 99));
    const ws0 = workspaces[0]!;
    expect(await b.latest(access.itemId, ws0, "checkpoint")).toEqual(unrecorded);
    expect(await b.latest(access.itemId, ws0, "checkpoint", "a".repeat(40))).toEqual(recorded);
    expect(await b.latest(access.itemId, ws0, "checkpoint", "d".repeat(40))).toBeNull();
    expect(await b.latest(access.itemId, workspaces[1]!, "checkpoint", "a".repeat(40))).toBeNull();

    const [stored] = [...objects.objects.keys()].filter((k) => k.includes(recorded.id));
    const sealed = objects.objects.get(stored!)!;
    const tampered = Buffer.from(sealed);
    tampered.writeUInt8(tampered.at(-1)! ^ 0xff, tampered.length - 1);
    objects.objects.set(stored!, tampered);
    await expect(collect(b.read(recorded))).rejects.toThrow(bundles.RunBundleCorruptError);
    objects.objects.delete(stored!);
    const outage = collect(b.read(recorded));
    await expect(outage).rejects.toThrow(RunFileStorageError);
    await expect(outage).rejects.not.toThrow(bundles.RunBundleCorruptError);
  });

  test("cancellation and prunes reclaim partial uploads but keep the live candidate and checkpoint", async () => {
    const access = await start("cancel");
    let landed = async () => {};
    const write = async (name: string, bytes: Uint8Array) => {
      await objects.write(name, bytes);
      await [landed, (landed = async () => {})][0]!();
    };
    const b = bundles.createRunBundles({ db, work, objects: { ...objects, write }, key, now });
    const checkpoint = await put(b, at(access, "checkpoint"), MARKER);
    const candidate = await put(b, at(access, "candidate"), big.subarray(0, 99));
    const live = objects.objects.size;

    const [[, one], [offset, two]] = parts(big) as [[number, Uint8Array], [number, Uint8Array]];
    await b.upload(access, chunk(at(access, "checkpoint", 1), 0, one));
    landed = async () => {
      await work.finish(access.runId, 1);
      expect(await b.prune()).toBe(1);
    };
    const late = chunk(at(access, "checkpoint", 1), offset, two);
    await expect(b.upload(access, late)).rejects.toThrow();
    await b.prune();
    expect(objects.objects.size).toBe(live + 2);
    clock += bundles.RUN_BUNDLE_RESERVATION_MS + 1;
    await b.prune();
    expect(objects.objects.size).toBe(live);
    expect(await collect(b.read(checkpoint))).toEqual(MARKER);
    expect(await collect(b.read(candidate))).toEqual(big.subarray(0, 99));

    const setState = (state: string) =>
      seed(db, (q) =>
        q.orm.update(q.t.workItem).set({ state }).where(eq(q.t.workItem.id, access.itemId)),
      );
    await setState("failed");
    expect(await b.prune()).toBe(0);
    await setState("merged");
    expect(await b.prune()).toBe(2);
    clock += bundles.RUN_BUNDLE_RESERVATION_MS + 1;
    await b.prune();
    expect(objects.objects.size).toBe(0);
    expect(await rows()).toBe(0);
  });

  async function storedCandidate(name: string, branch = "paws/item") {
    sh(root, `git init -q -b main ${name} && cd ${name} && git commit -q --allow-empty -m base`);
    const origin = join(root, name);
    const base = sh(origin, "git rev-parse main");
    sh(origin, `git commit -q --allow-empty -m newer && git switch -q -c '${branch}'`);
    const candidate = sh(
      origin,
      "echo c > f && git add f && git commit -q -m c && git rev-parse HEAD",
    );
    sh(origin, "git bundle create -q ../b.bundle main..HEAD");
    const remote = join(root, `${name}-remote`);
    sh(
      root,
      `git init -q --bare ${remote} && git -C ${origin} push -q ${remote} main 'main~1:refs/heads/${branch}'`,
    );
    const access = await start(name);
    const to = at(access, "candidate");
    const bytes = readFileSync(join(root, "b.bundle"));
    const b = bundles.createRunBundles({ db, work, objects, key });
    for (const [offset, part] of parts(bytes)) await b.upload(access, chunk(to, offset, part));
    const sealed = { baseSha: base, candidateSha: candidate };
    const receipt = await b.finish(access, { ...finishOf(to, bytes), ...sealed });
    const wrong = { ...receipt, candidateSha: sh(remote, "git rev-parse main") };
    let reads = 0;
    const read: bundles.RunBundles["read"] = (r) => (reads++, b.read(r));
    const host = createFakeRepositoryAccess({ [receipt.repository]: remote });
    const publishAllowed = (
      ref: string,
      allowed: bundles.AllowedPositions,
      beforePush: bundles.StoredBundlePublication["beforePush"] = async () => {},
      r = receipt,
    ) =>
      bundles.publishStoredBundle(r, {
        ...{ bundles: { read }, access: host, repository: receipt.repository },
        ...{ ref, allowed, beforePush },
      });
    const publish = (
      ref: string,
      expected: string | null,
      r = receipt,
      beforePush?: bundles.StoredBundlePublication["beforePush"],
    ) =>
      publishAllowed(
        ref,
        { absent: expected === null, heads: expected === null ? [] : [expected] },
        beforePush,
        r,
      );
    const pushed: recovery.PublishReceipt = async (r, p) => {
      await publishAllowed(p.ref, p.allowed, p.beforePush, (await b.receipt(r.id, r.workspaceId))!);
    };
    const fixture = { base, candidate, remote, publish, publishAllowed, pushed, host, wrong };
    return { ...fixture, access, receipt, read, reads: () => reads };
  }

  test("pushes a stored candidate to a branch at its expected tip, then leaves it alone", async () => {
    const s = await storedCandidate("publish");
    const mismatched = s.publish("paws/item", s.base, s.wrong);
    await expect(mismatched).rejects.toThrow("does not carry its receipt's candidate");
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await s.publish("paws/item", s.base)).toEqual({ ref: "paws/item", head: s.candidate });
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.candidate);
    expect(sh(s.remote, "git show paws/item:f")).toBe("c");
    expect(s.reads()).toBe(2);

    s.host.calls.length = 0;
    expect(await s.publish("paws/item", s.base)).toEqual({ ref: "paws/item", head: s.candidate });
    expect(s.reads()).toBe(2);
    expect(s.host.calls).toEqual(["write fixture/repository"]);
  });

  test("refuses a branch that moved past the expected tip and pushes a hidden ref", async () => {
    const s = await storedCandidate("moved");
    sh(s.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    const theirs = sh(s.remote, "git rev-parse paws/item");
    const error = await s.publish("paws/item", s.base).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BranchMovedError);
    expect((error as BranchMovedError).tip).toBe(theirs);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(theirs);
    expect(s.reads()).toBe(0);

    const hidden = "refs/paws/checkpoints/paws/item";
    const lost = s.publish(hidden, null, undefined, async () => {
      throw new Error("Paws no longer owns this run");
    });
    await expect(lost).rejects.toThrow("no longer owns");
    expect(sh(s.remote, `git rev-parse --verify -q ${hidden} || echo absent`)).toBe("absent");
    expect(await s.publish(hidden, null)).toEqual({ ref: hidden, head: s.candidate });
    expect(sh(s.remote, `git rev-parse ${hidden}`)).toBe(s.candidate);
    await expect(s.publish("refs/heads/main", s.base)).rejects.toThrow("hidden Paws ref");
  });

  test("an absent hidden ref is leased as absent, and a branch name may carry a #", async () => {
    const s = await storedCandidate("lease", "fix#123");
    const hidden = "refs/paws/checkpoints/lease";
    const taken = s.publish(hidden, null, undefined, async () => {
      sh(s.remote, `git update-ref ${hidden} ${s.base}`);
    });
    const error = await taken.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BranchMovedError);
    expect(sh(s.remote, `git rev-parse ${hidden}`)).toBe(s.base);

    expect(await s.publish("fix#123", s.base)).toEqual({ ref: "fix#123", head: s.candidate });
    expect(sh(s.remote, "git rev-parse 'fix#123'")).toBe(s.candidate);
  });

  test("pushes from any allowed position and leases the one it read", async () => {
    const s = await storedCandidate("allowed");
    const main = sh(s.remote, "git rev-parse main");
    const allowed = { absent: false, heads: [main, s.base] };
    await expect(s.publishAllowed("paws/new", { ...allowed, heads: [] })).rejects.toBeInstanceOf(
      BranchMovedError,
    );

    const raced = s.publishAllowed("paws/item", allowed, async () => {
      sh(s.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m new main^{tree})");
    });
    await expect(raced).rejects.toBeInstanceOf(BranchMovedError);
    expect(sh(s.remote, "git log -1 --format=%s paws/item")).toBe("new");

    sh(s.remote, `git update-ref refs/heads/paws/item ${s.base}`);
    await s.publishAllowed("paws/item", allowed);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.candidate);
    await s.publishAllowed("paws/new", { absent: true, heads: [] });
    expect(sh(s.remote, "git rev-parse paws/new")).toBe(s.candidate);
  });

  test("a failed check pushes nothing, and a push without a check does not compile", async () => {
    const s = await storedCandidate("checked");
    const refused = s.publish("paws/item", s.base, undefined, async ({ git }) => {
      expect((await git(["show", `${s.candidate}:f`])).trim()).toBe("c");
      throw new Error("not this commit");
    });
    await expect(refused).rejects.toThrow("not this commit");
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    const input = { bundles: { read: s.read }, access: s.host, repository: "fixture/repository" };
    const unchecked = { ...input, ref: "paws/item", allowed: { absent: false, heads: [s.base] } };
    // @ts-expect-error every push names its check
    const missing: bundles.StoredBundlePublication = unchecked;
    expect(missing.beforePush).toBeUndefined();
  });

  test("a refused repository and a host without an answer stay different", async () => {
    const s = await storedCandidate("answers");
    const failure = () => s.publish("paws/item", s.base).catch((error: unknown) => error);
    s.host.answers.write = { state: "refused", message: "no access" };
    const refused = await failure();
    expect(refused).toBeInstanceOf(RepositoryRefusedError);
    expect(refused).toMatchObject({ message: "no access" });
    expect(isTransient(refused)).toBe(false);
    s.host.answers.write = {
      state: "unavailable",
      message: "try later",
      retryAt: Date.now() + 1e6,
    };
    const unavailable = await failure();
    expect(unavailable).toBeInstanceOf(RepositoryUnavailableError);
    expect(isTransient(unavailable)).toBe(true);
    expect(retryAfterMs(unavailable)).toBeGreaterThan(9e5);
    expect(s.reads()).toBe(0);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    s.host.answers = {};
    const other = { ...s.receipt, repository: "fixture/other" };
    await expect(s.publish("paws/item", s.base, other)).rejects.toThrow("another repository");
  });

  async function patchCommand(commandId: string, edit: (command: EditableCommand) => void) {
    const envelope = await db.run((q) => store.runnerCommandEnvelopeSteps(q, commandId));
    const signed = JSON.parse(envelope!) as { payload: string };
    const command = JSON.parse(Buffer.from(signed.payload, "base64url").toString("utf8"));
    edit(command);
    signed.payload = Buffer.from(JSON.stringify(command)).toString("base64url");
    const patched = { envelope: signed };
    const where = (q: store.Q) => eq(q.t.runnerCommand.id, commandId);
    await seed(db, (q) => q.orm.update(q.t.runnerCommand).set(patched).where(where(q)));
  }
  const setWhere = (table: "runnerWork" | "workItem", id: string, values: object) =>
    seed(db, (q) =>
      table === "runnerWork"
        ? q.orm.update(q.t.runnerWork).set(values).where(eq(q.t.runnerWork.runId, id))
        : q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, id)),
    );

  async function lostCandidate(name: string) {
    const s = await storedCandidate(name);
    const { runId, commandId, itemId } = s.access;
    await patchCommand(commandId, (command) => (command.repository.baseSha = s.base));
    await setWhere("workItem", itemId, { branchName: "paws/item" });
    const schedule = (q: store.Q) => store.scheduleLostPublicationSteps(q, runId, 1, clock);
    expect(await db.transaction(schedule)).toBe(true);
    expect(await db.transaction(schedule)).toBe(true);
    const jobKey = `${bundles.PUBLISH_BUNDLE_JOB}:${runId}:1`;
    const jobs = await db.run((q) =>
      q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, jobKey))),
    );
    expect(jobs.map((job) => job.payload)).toEqual([{ receiptId: s.receipt.id }]);
    const results = () =>
      db.run((q) =>
        q.all(q.orm.select().from(q.t.runnerResult).where(eq(q.t.runnerResult.runId, runId))),
      );
    const commands = async () =>
      (await db.run((q) => q.all(q.orm.select().from(q.t.runnerCommand)))).length;
    const claim = { current: true };
    const context: store.JobContext = {
      signal: new AbortController().signal,
      isCurrent: async () => claim.current,
      // oxlint-disable-next-line require-yield
      *isCurrentSteps() {
        return claim.current;
      },
      extendLease: async () => claim.current,
    };
    const pushes: string[] = [];
    const answer = async () =>
      (await db.run((q) => store.runBundleSteps(q, { id: s.receipt.id })))!.publication;
    const forget = () => seed(db, (q) => q.orm.update(q.t.runBundle).set({ publication: null }));
    const run = (publish: recovery.PublishReceipt = s.pushed) =>
      recovery.publishBundleHandler(
        db,
        async (r, p) => {
          pushes.push(`${p.ref} ${p.allowed.heads.join()}`);
          await publish(r, p);
        },
        (q, id, workspaceId) => work.scopeSteps(q, id, workspaceId),
        now,
      )(jobs[0] as unknown as store.Job, context);
    const tip = () => sh(s.remote, "git rev-parse paws/item");
    return { ...s, answer, forget, run, results, commands, claim, pushes, tip, runId };
  }

  async function waitingTurn(name: string) {
    const r = await lostCandidate(name);
    const { runId, commandId } = r.access;
    const wait = { runId, commandId, generation: 1, deadline: clock + 60_000, wakeAt: clock };
    await db.transaction((q) => store.parkRunnerTurnWaitSteps(q, { ...wait, now: clock }));
    await db.transaction((q) => store.loseRunnerWorkSteps(q, runId, 1, clock));
    const awaiting = () =>
      db.transaction((q) => store.awaitLostPublicationSteps(q, runId, 1, clock));
    const turnWait = () => db.run((q) => store.runnerTurnWaitSteps(q, runId));
    const workRow = () =>
      db.run((q) =>
        q.one(q.orm.select().from(q.t.runnerWork).where(eq(q.t.runnerWork.runId, runId))),
      );
    return { ...r, awaiting, turnWait, workRow };
  }

  test("lost work waits for its published result, which a restarted Paws attaches to", async () => {
    const r = await waitingTurn("attach");
    expect(await r.awaiting()).toBe(true);
    expect(await r.workRow()).toMatchObject({ endedAt: null, lostAt: clock });
    expect(await r.turnWait()).toMatchObject({ commandId: r.access.commandId, resultReady: false });
    const grant = work.issueGrant({ ...r.access, generation: 1 });
    await expect(grant).rejects.toThrow("fenced");
    await r.run();
    expect(r.tip()).toBe(r.candidate);
    expect(await r.awaiting()).toBe(true);
    expect(await r.turnWait()).toMatchObject({ commandId: r.access.commandId, resultReady: true });
    const leased = (q: store.Q) =>
      store.leasedRunnerWorkCommandSteps(q, r.runId, Number.MAX_SAFE_INTEGER);
    expect(await db.run(leased)).toMatchObject({ generation: 1 });
  });

  test("a refused push ends the lost work and its turn wait, so the turn runs again", async () => {
    const r = await waitingTurn("refused");
    sh(r.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    await r.run();
    expect(r.pushes).toHaveLength(1);
    expect(await r.awaiting()).toBe(false);
    expect(await r.turnWait()).toBeNull();
    const waitKey = store.runnerTurnWaitKey(r.runId, 1);
    expect(await db.run((q) => store.jobStatusByKeySteps(q, waitKey))).toBe("cancelled");
    expect(await r.workRow()).toMatchObject({ endedAt: clock, lostAt: clock });
    expect(await r.results()).toHaveLength(0);
  });

  test("a stale claim leaves lost work alone, and a recovery whose retries ran out releases it", async () => {
    const r = await waitingTurn("dead");
    sh(r.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    r.claim.current = false;
    await r.run();
    expect(await r.workRow()).toMatchObject({ endedAt: null, lostAt: clock });
    expect(await r.awaiting()).toBe(true);
    const jobKey = `${bundles.PUBLISH_BUNDLE_JOB}:${r.runId}:1`;
    await db.run((q) =>
      q.exec(q.orm.update(q.t.job).set({ status: "dead" }).where(eq(q.t.job.jobKey, jobKey))),
    );
    expect(await r.awaiting()).toBe(false);
    await db.transaction((q) => store.loseRunnerWorkSteps(q, r.runId, 1, clock));
    expect(await r.workRow()).toMatchObject({ endedAt: clock, lostAt: clock });
    expect(await r.results()).toHaveLength(0);
  });

  test("publish_bundle pushes a sealed candidate once and records its result once", async () => {
    const r = await lostCandidate("recover");
    await db.transaction((q) => store.loseRunnerWorkSteps(q, r.runId, 1, clock));
    const before = await r.commands();
    await r.run(async (receipt, p) => {
      await r.pushed(receipt, p);
      r.claim.current = false;
    });
    expect(r.tip()).toBe(r.candidate);
    expect(await r.results()).toHaveLength(0);
    r.claim.current = true;
    await r.run();
    await r.run();
    expect(r.reads()).toBe(1);
    expect(r.pushes).toEqual([`paws/item ${r.base}`, `paws/item ${r.base}`]);
    const recorded = await r.results();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ generation: 1, commandId: r.access.commandId });
    expect(recorded[0]!.payload).toMatchObject({
      candidateSha: r.candidate,
      stopReason: "end_turn",
    });
    expect(await r.commands()).toBe(before);
  });

  test("publish_bundle leaves a moved branch, stale work, private inputs or a cancelled item alone", async () => {
    const r = await lostCandidate("guards");
    sh(r.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    const theirs = r.tip();
    await r.run();
    expect(r.tip()).toBe(theirs);
    expect(await r.answer()).toEqual({ state: "moved", head: theirs });
    await r.forget();
    sh(r.remote, `git update-ref refs/heads/paws/item ${r.base}`);

    const generation = (value: number) => setWhere("runnerWork", r.runId, { generation: value });
    await generation(2);
    await r.run();
    expect(await r.answer()).toMatchObject({ state: "refused", reason: "no_longer_current" });
    await generation(1);
    await r.forget();
    await r.run(async (receipt, p) => {
      await generation(2);
      await r.pushed(receipt, p);
    });
    await generation(1);
    expect(await r.answer()).toMatchObject({ state: "refused", reason: "no_longer_current" });
    await r.forget();
    r.claim.current = false;
    await r.run();
    expect(await r.answer()).toBeNull();
    r.claim.current = true;
    const file = { id: 0, path: "f", mimeType: "text/plain", sizeBytes: 1, sha256: "0".repeat(64) };
    await patchCommand(r.access.commandId, (command) => (command.inputFiles = [file]));
    await r.run();
    expect(await r.answer()).toMatchObject({ state: "refused", reason: "private_files" });
    expect(r.tip()).toBe(r.base);

    await r.forget();
    await setWhere("workItem", r.access.itemId, { state: "cancelled" });
    const pushes = r.pushes.length;
    await r.run();
    expect(r.pushes).toHaveLength(pushes);
    expect(r.tip()).toBe(r.base);
    expect(await r.results()).toHaveLength(0);
  });
});
