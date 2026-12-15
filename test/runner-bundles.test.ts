import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import * as store from "../src/db";
import { BranchMovedError, type GitHubClient } from "../src/github";
import { createRunnerControl } from "../src/runner-control";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import { RUN_BUNDLE_CHUNK_BYTES as CHUNK, type RunBundleKind } from "../src/runner-protocol";
import * as bundles from "../src/runner-bundles";
import * as recovery from "../src/runner-backend";
import { createFakeRunFileObjects, RunFileStorageError, sealRunFileChunk } from "../src/run-files";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import * as ws from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

type EditableCommand = { repository: { baseSha: string }; inputFiles?: { path: string }[] };
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const remoteUrl = "https://github.com/fixture/repository.git";
const repository = { owner: "fixture", repo: "repository", remoteUrl, baseSha: "a".repeat(40) };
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
  ...{ candidateSha: "b".repeat(40), expectedHead: null },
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
    await store.bindWorkItemRepository(db, item.id, repository);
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
    const sealed = { baseSha: base, candidateSha: candidate, expectedHead: base };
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
      if (++finished % 8 === 0) clock += 500; // Eight GETs of 500 ms in flight.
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
    await waitFor(() => authorized === 4); // Two uploads, the finish and its retry.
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
    // The candidate sits on a newer main the receipt's base doesn't contain.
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
    const sealed = { baseSha: base, candidateSha: candidate, expectedHead: base };
    const receipt = await b.finish(access, { ...finishOf(to, bytes), ...sealed });
    const wrong = { ...receipt, candidateSha: sh(remote, "git rev-parse main") };
    let reads = 0;
    const read: bundles.RunBundles["read"] = (r) => (reads++, b.read(r));
    const calls: string[] = [];
    const client: GitHubClient = {
      async request({ method, path }) {
        calls.push(`${method} ${path}`);
        const ref = decodeURIComponent(path.replace("/repos/fixture/repository/git/ref/", "refs/"));
        const tip = sh(remote, `git rev-parse --verify -q ${ref} || true`);
        return tip
          ? { status: 200, body: { object: { sha: tip, type: "commit" } } }
          : { status: 404, body: {} };
      },
    };
    const publish = (
      ref: string,
      expected: string | null,
      r = receipt,
      beforePush?: bundles.StoredBundlePublication["beforePush"],
    ) =>
      bundles.publishStoredBundle(r, {
        ...{ bundles: { read }, client, ref, expected, remoteUrl: remote, beforePush },
        tokenProvider: { mode: "token", tokenFor: async () => "token" },
      });
    const pushed: recovery.PublishReceipt = async (r, p) => {
      const stored = (await b.receipt(r.id, r.workspaceId))!;
      await publish(p.ref, p.expected, stored, p.beforePush);
    };
    return {
      base,
      candidate,
      remote,
      publish,
      pushed,
      calls,
      wrong,
      client,
      access,
      receipt,
      ...{ reads: () => reads },
    };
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

    s.calls.length = 0;
    expect(await s.publish("paws/item", s.base)).toEqual({ ref: "paws/item", head: s.candidate });
    expect(s.reads()).toBe(2);
    expect(s.calls).toEqual(["GET /repos/fixture/repository/git/ref/heads/paws/item"]);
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
    expect(await s.publish(hidden, null)).toEqual({ ref: hidden, head: s.candidate });
    expect(sh(s.remote, `git rev-parse ${hidden}`)).toBe(s.candidate);
    await expect(s.publish("refs/heads/main", s.base)).rejects.toThrow("hidden Paws ref");
  });

  test("an absent hidden ref is leased as absent, and a branch name may carry a #", async () => {
    const s = await storedCandidate("lease", "fix#123");
    const hidden = "refs/paws/checkpoints/lease";
    let created = false;
    const { request } = s.client;
    s.client.request = async (call) => {
      const read = await request(call);
      // Another publisher creates the ref at an ancestor right after this one saw it absent.
      if (!created && call.path.endsWith("/checkpoints/lease")) {
        created = true;
        sh(s.remote, `git update-ref ${hidden} ${s.base}`);
      }
      return read;
    };
    const error = await s.publish(hidden, null).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BranchMovedError);
    expect(sh(s.remote, `git rev-parse ${hidden}`)).toBe(s.base);

    expect(await s.publish("fix#123", s.base)).toEqual({ ref: "fix#123", head: s.candidate });
    expect(sh(s.remote, "git rev-parse 'fix#123'")).toBe(s.candidate);
    expect(s.calls).toContain("GET /repos/fixture/repository/git/ref/heads/fix%23123");
  });

  async function patchCommand(commandId: string, edit: (command: EditableCommand) => void) {
    const envelope = (await db.run((q) => store.runnerCommandEnvelopeSteps(q, commandId)))!;
    const signed = JSON.parse(envelope) as { payload: string };
    const command = JSON.parse(Buffer.from(signed.payload, "base64url").toString("utf8"));
    edit(command);
    signed.payload = Buffer.from(JSON.stringify(command)).toString("base64url");
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerCommand)
        .set({ envelope: signed })
        .where(eq(q.t.runnerCommand.id, commandId)),
    );
  }

  const handler = (publish: recovery.PublishReceipt, clockAt?: () => number) =>
    recovery.publicationRecoveryHandler(
      db,
      publish,
      (q, runId, workspaceId) => work.scopeSteps(q, runId, workspaceId),
      clockAt,
    );

  async function lost(s: Awaited<ReturnType<typeof storedCandidate>>) {
    const { runId, commandId } = s.access;
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ branchName: "paws/item" })
        .where(eq(q.t.workItem.currentRunId, runId)),
    );
    await patchCommand(commandId, (command) => (command.repository.baseSha = s.base));
    const scheduled = await db.transaction((q) =>
      store.scheduleLostPublicationSteps(q, runId, 1, clock),
    );
    expect(scheduled).toBe(true);
    const jobKey = `${recovery.PUBLICATION_RECOVERY_JOB}:${runId}:1`;
    const [job] = await db.run((q) =>
      q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, jobKey))),
    );
    const results = () =>
      db.run((q) =>
        q.all(q.orm.select().from(q.t.runnerResult).where(eq(q.t.runnerResult.runId, runId))),
      );
    return { job: job as unknown as store.Job, results, runId };
  }

  async function sealedRun(name: string) {
    const s = await storedCandidate(name);
    const { runId, commandId } = s.access;
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ branchName: "paws/item" })
        .where(eq(q.t.workItem.currentRunId, runId)),
    );
    await patchCommand(commandId, (command) => (command.repository.baseSha = s.base));
    const turn = { runId, commandId, generation: 1, deadline: clock + 60_000 };
    await db.transaction((q) =>
      store.parkRunnerTurnWaitSteps(q, { ...turn, wakeAt: clock + 60_000, now: clock }),
    );
    const finished = { queue: "resume", jobKey: `old:${name}`, payload: { itemId: name } };
    await seed(db, (q) =>
      q.orm
        .insert(q.t.job)
        .values({ ...finished, status: "done", runAt: clock, createdAt: clock, finishedAt: clock }),
    );
    const jobs = () =>
      db.run((q) =>
        q.all(
          q.orm
            .select({ queue: q.t.job.queue, key: q.t.job.jobKey, status: q.t.job.status })
            .from(q.t.job)
            .where(sql`${q.t.job.status} IN ('pending', 'running')`),
        ),
      );
    const item = () => db.run((q) => store.getWorkItemSteps(q, name));
    const wait = () => db.run((q) => store.runnerTurnWaitSteps(q, runId));
    return { s, runId, jobs, item, wait, publication: `recover_publication:${runId}:1` };
  }

  test("a heartbeat loss with a sealed candidate keeps the turn wait and holds off the orphan sweep", async () => {
    const r = await sealedRun("heartbeat");
    await db.transaction((q) => store.loseRunnerWorkSteps(q, r.runId, 1, clock));
    expect((await r.wait())?.generation).toBe(1);
    expect(await r.jobs()).toContainEqual(
      expect.objectContaining({ key: r.publication, status: "pending" }),
    );
    const later = clock + 3_600_000;
    expect(await store.requeueOrphanedWork(db, later)).toEqual([]);
    expect(await store.closeExpiredRunnerLeases(db, later)).toEqual([]);
    expect((await r.item())?.state).toBe("running");
    expect((await r.jobs()).filter((job) => job.queue === "resume")).toEqual([]);

    await db.transaction((q) =>
      store.closeRunnerTurnWaitSteps(q, r.runId, 1, "cancelled", "test", later),
    );
    expect(await store.requeueOrphanedWork(db, later)).toEqual(["heartbeat"]);
  });

  test("an expired lease with a sealed candidate schedules publication on the sweep, not another turn", async () => {
    const r = await sealedRun("sweep");
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ leaseUntil: clock - 3_600_000 })
        .where(eq(q.t.runnerWork.runId, r.runId)),
    );
    expect(await store.closeExpiredRunnerLeases(db, clock)).toEqual([r.runId]);
    expect((await r.item())?.state).toBe("running");
    expect((await db.run((q) => store.getRunSteps(q, r.runId)))?.status).toBe("active");
    expect(await r.jobs()).toEqual([
      expect.objectContaining({ queue: "runner.turn" }),
      expect.objectContaining({ key: r.publication }),
    ]);
    expect(await store.requeueOrphanedWork(db, clock + 3_600_000)).toEqual([]);
  });

  test("startup schedules publication for a sealed candidate whose lease expired while Paws was down", async () => {
    const r = await sealedRun("startup");
    await seed(db, (q) =>
      q.orm
        .update(q.t.runnerWork)
        .set({ leaseUntil: clock - 3_600_000 })
        .where(eq(q.t.runnerWork.runId, r.runId)),
    );
    const decisions = await store.recoverOnStartup(db, clock);
    expect(decisions).not.toContainEqual({ type: "ask_restart" });
    expect((await r.item())?.state).toBe("running");
    expect(await r.jobs()).toContainEqual(expect.objectContaining({ key: r.publication }));
    expect((await r.wait())?.generation).toBe(1);
    const turns = (await r.jobs()).filter((job) => job.key?.startsWith("lease-expired"));
    expect(turns).toEqual([]);
  });

  test("a recovery that cannot publish ends the turn wait and follows the lease expiry", async () => {
    const r = await sealedRun("refused");
    await db.transaction((q) => store.loseRunnerWorkSteps(q, r.runId, 1, clock));
    const [job] = await db.run((q) =>
      q.all(q.orm.select().from(q.t.job).where(eq(q.t.job.jobKey, r.publication))),
    );
    sh(r.s.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    await handler(r.s.pushed, now)(job as unknown as store.Job);
    expect(await r.wait()).toBeNull();
    expect((await db.run((q) => store.getRunSteps(q, r.runId)))?.status).toBe("lost");
    expect((await r.item())?.state).not.toBe("running");
    expect(await r.jobs()).toContainEqual(
      expect.objectContaining({ key: `lease-expired:refused:${r.runId}:1` }),
    );
  });

  test("a replacement publishes a lost runner's sealed candidate once, without another turn", async () => {
    const s = await storedCandidate("recover");
    const { job, results, runId } = await lost(s);
    const assignment = await db.run((q) => store.runnerWorkAssignmentSteps(q, runId));
    expect(assignment?.endedAt).not.toBeNull();
    const handle = handler(s.pushed, now);
    await handle(job);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.candidate);
    await handle(job);
    expect(s.reads()).toBe(1);
    const recorded = await results();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ generation: 1, commandId: s.access.commandId });
    expect(recorded[0]!.payload).toMatchObject({
      candidateSha: s.candidate,
      stopReason: "end_turn",
    });
  });

  test("a recovery retries outages and never overwrites a moved branch or publishes stale work", async () => {
    const s = await storedCandidate("guards");
    const { job, results, runId } = await lost(s);
    const outage = handler(async () => {
      throw new Error("GitHub is unavailable");
    });
    await expect(outage(job)).rejects.toThrow("GitHub is unavailable");

    sh(s.remote, "git update-ref refs/heads/paws/item $(git commit-tree -m theirs main^{tree})");
    const theirs = sh(s.remote, "git rev-parse paws/item");
    await handler(s.pushed)(job);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(theirs);
    expect(await results()).toHaveLength(0);

    const pushes: string[] = [];
    const counted = handler(async (_r, p) => {
      pushes.push(p.ref);
    });
    await seed(db, (q) =>
      q.orm.update(q.t.runnerWork).set({ generation: 2 }).where(eq(q.t.runnerWork.runId, runId)),
    );
    await counted(job);
    await seed(db, (q) =>
      q.orm.update(q.t.runnerWork).set({ generation: 1 }).where(eq(q.t.runnerWork.runId, runId)),
    );
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "cancelled" })
        .where(eq(q.t.workItem.currentRunId, runId)),
    );
    await counted(job);
    expect(pushes).toEqual([]);
    expect(await results()).toHaveLength(0);
  });

  test("a receipt without an expected head never overwrites an existing branch", async () => {
    const s = await storedCandidate("unchanged");
    const { job, results } = await lost(s);
    await seed(db, (q) =>
      q.orm
        .update(q.t.runBundle)
        .set({ expectedHead: null })
        .where(eq(q.t.runBundle.id, s.receipt.id)),
    );
    await handler(s.pushed, now)(job);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await results()).toHaveLength(0);
  });

  test("a recovery does not push for a run that lost access to its repository", async () => {
    const s = await storedCandidate("scope");
    const { job, results } = await lost(s);
    const denied = recovery.publicationRecoveryHandler(
      db,
      s.pushed,
      // oxlint-disable-next-line require-yield
      function* () {
        throw new Error("Run is outside the runner workspace repository access.");
      },
      now,
    );
    await expect(denied(job)).rejects.toThrow("outside the runner workspace repository access");
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await results()).toHaveLength(0);
  });

  test("a recovery applies the command's history checks and re-checks authority before the push", async () => {
    const s = await storedCandidate("history");
    const { job, results, runId } = await lost(s);
    const stale = handler(async (r, p) => {
      await seed(db, (q) =>
        q.orm.update(q.t.runnerWork).set({ generation: 2 }).where(eq(q.t.runnerWork.runId, runId)),
      );
      await s.pushed(r, p);
    });
    await stale(job);
    await seed(db, (q) =>
      q.orm.update(q.t.runnerWork).set({ generation: 1 }).where(eq(q.t.runnerWork.runId, runId)),
    );
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);

    await patchCommand(s.access.commandId, (command) => (command.inputFiles = [{ path: "f" }]));
    await handler(s.pushed, now)(job);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await results()).toHaveLength(0);
  });

  test("a recovery refuses a candidate that does not descend from the command's base", async () => {
    const s = await storedCandidate("unrelated");
    const { job, results } = await lost(s);
    const orphan = sh(s.remote, "git commit-tree -m other main^{tree}");
    sh(s.remote, `git update-ref refs/heads/other ${orphan}`);
    await patchCommand(s.access.commandId, (command) => (command.repository.baseSha = orphan));
    await seed(db, (q) =>
      q.orm
        .update(q.t.runBundle)
        .set({ baseSha: orphan, expectedHead: s.base })
        .where(eq(q.t.runBundle.id, s.receipt.id)),
    );
    await handler(s.pushed, now)(job);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await results()).toHaveLength(0);
  });

  test("a recovery that lost its job claim does not push", async () => {
    const s = await storedCandidate("claim");
    const { job, results } = await lost(s);
    const context = {
      signal: new AbortController().signal,
      isCurrent: async () => false,
      *isCurrentSteps(q: store.Q) {
        return (yield* store.jobStatusByKeySteps(q, "another-claim")) === "running";
      },
      extendLease: async () => false,
    } as unknown as store.JobContext;
    await handler(s.pushed, now)(job, context);
    expect(sh(s.remote, "git rev-parse paws/item")).toBe(s.base);
    expect(await results()).toHaveLength(0);
  });
});
