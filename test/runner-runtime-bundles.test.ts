import { afterEach, beforeEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import * as store from "../src/db";
import * as bundles from "../src/runner-bundles";
import { createFakeRunFileObjects } from "../src/run-files";
import { createRunnerControl } from "../src/runner-control";
import { RunnerRequestError } from "../src/runner-daemon";
import { createRunnerKey, initializeRunnerAuthority } from "../src/runner-identity";
import type { RunnerCommand, RunnerResult } from "../src/runner-protocol";
import { runnerFailureStatus } from "../src/runner-protocol";
import { openRunnerRuntime } from "../src/runner-runtime";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import * as ws from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const linuxUser =
  process.platform === "linux" && process.getuid!() !== 0 && process.getgid!() !== 0;
const remoteUrl = "https://github.com/fixture/repository.git";
const account = { accountId: "account-1", bindingId: "binding-1" };
type Run = Extract<RunnerCommand, { type: "run" }>;
type Fault = "drop-chunk" | "lose-finish" | "crash-before-push" | "no-route";

function git(args: string[], cwd: string) {
  const env = { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" };
  const identity = ["-c", "user.name=F", "-c", "user.email=f@x.invalid"];
  const child = Bun.spawnSync(["git", ...identity, ...args], { cwd, env });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

let db: store.Db, close: () => Promise<void>, root: string, work: RunnerWork;
let runnerId: string, workspaceId: string, skew: number;
beforeEach(async () => {
  ({ db, close } = await tempStore());
  root = tempHome();
  const user = { id: ws.workspaceId(), linearUserId: "org", name: "org", email: "o@x.y" };
  const userId = await store.putWorkspaceUser(db, user);
  const tokenHash = ws.workspaceTokenHash(await ws.issueWorkspaceBootstrap(db, "org", Date.now()));
  ({ id: workspaceId } = await store.consumeWorkspaceBootstrap(db, {
    ...{ id: ws.workspaceId(), organizationId: "org", name: "org", userId, tokenHash },
    now: Date.now(),
  }));
  const principal = {
    ...{ workspaceId, userId, role: "admin" as const, authenticatedAt: Date.now(), teamIds: [] },
  };
  const repo = { workspaceId, repository: "fixture/repository", teamId: "team" };
  await seed(db, (q) => q.orm.insert(q.t.workspaceRepository).values(repo));
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const control = createRunnerControl({ store: db, authority, disconnect() {} });
  const pending = { name: "runner", csr: (await createRunnerKey(join(root, "runner"))).csr };
  const { token } = await control.createEnrollment(principal, pending);
  ({ runnerId } = await control.enroll({ ...pending, token }));
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "active" }).where(eq(q.t.runner.id, runnerId)),
  );
  const privateKey = generateKeyPairSync("ed25519").privateKey;
  skew = 0;
  const now = () => Date.now() + skew;
  const eventKey = Buffer.alloc(32, 7);
  work = createRunnerWork({ store: db, keyId: "k", privateKey, eventKey, now });
});
afterEach(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

async function fixture(faults: Fault[] = []) {
  const source = join(root, "source");
  mkdirSync(source);
  git(["init", "-q", "-b", "main"], source);
  git(["commit", "-q", "--allow-empty", "-m", "base"], source);
  const baseSha = git(["rev-parse", "HEAD"], source);
  const origin = join(root, "origin.git");
  git(["clone", "-q", "--bare", source, origin], root);
  writeFileSync(join(source, "blob.bin"), randomBytes(1_200_000));
  git(["add", "."], source);
  git(["commit", "-q", "-m", "candidate"], source);
  const candidateSha = git(["rev-parse", "HEAD"], source);
  git(["bundle", "create", "-q", join(root, "candidate.bundle"), `${baseSha}..HEAD`], source);

  const repository = { owner: "fixture", repo: "repository", remoteUrl, baseSha };
  const item = await store.insertQueuedItem(db, { id: "item", now: Date.now(), sessionKey: "s" });
  const { run } = await store.beginImplementRun(db, item.id, Date.now());
  await store.recordLinearInstallation(db, {
    ...{ organizationId: "org", oauthClientId: "app", appUserId: "app-user" },
    ...{ sessionId: "s", teamId: "team", observedAtMs: Date.now() },
  });
  await store.bindLinearSessionTask(db, "s", item.delegationId, { actorId: "org" });
  await store.bindWorkItemRepository(db, item.id, repository);
  const assign = async (generation: number): Promise<Run> => {
    const at = Date.now() + skew;
    const command = {
      ...{ id: ws.workspaceId(), type: "run" as const, runnerId, workspaceId, runId: run.id },
      ...{ itemId: item.id, generation, issuedAt: at, expiresAt: at + 3_600_000, repository },
      ...{ profile: { agent: "claude" as const, model: "scripted" }, prompt: "Fix" },
    };
    await work.assign(command);
    return { ...command, account };
  };
  const command = await assign(1);
  const objects = createFakeRunFileObjects();
  const http = bundles.createRunBundlesHttp(
    bundles.createRunBundles({ db, work, objects, key: Buffer.alloc(32, 3) }),
  );

  const spool = { root: join(root, "spool"), runnerUid: process.getuid!(), agentGid: 0 };
  spool.agentGid = process.getgid!();
  const results = { root: join(root, "results"), agentUid: spool.runnerUid, resultsGid: 0 };
  results.resultsGid = spool.agentGid;
  for (const directory of [spool.root, results.root]) mkdirSync(directory);
  chmodSync(spool.root, 0o750);
  chmodSync(results.root, 0o770);
  const paired = { phase: "paired" as const, runnerId, workspaceId, fingerprint: "f" };
  const status = () => ({ ...paired, expiresAt: Date.now() + 3_600_000 });
  let pending: RunnerCommand[] = [command];
  let execution = "";
  let current = 0;
  const log: string[] = [];
  const posted: RunnerResult[] = [];
  let attempts = 0;
  let crashed = false;
  const once = (fault: Fault) => {
    const index = faults.indexOf(fault);
    if (index >= 0) faults.splice(index, 1);
    return index >= 0;
  };
  const refusal = (error: unknown) => new RunnerRequestError(runnerFailureStatus(error));
  async function open() {
    const instance = ++current;
    const gate = async () => {
      if (instance !== current) await new Promise<never>(() => {});
    };
    const post = async <T>(action: string, body: unknown, token: string): Promise<T> => {
      await gate();
      attempts++;
      if (faults.includes("no-route")) throw new RunnerRequestError(404);
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const url = `https://paws.invalid/v1/runs/${command.runId}/bundles/${action}`;
      const init = { method: "POST", headers, body: JSON.stringify(body) };
      const response = (await http(new Request(url, init), runnerId))!;
      const json = (await response.json()) as T & { error?: string };
      if (!response.ok) throw new RunnerRequestError(response.status, "POST", url, 0, json.error);
      return json;
    };
    return openRunnerRuntime({
      ...{ root, spool, results, repositoryRoot: join(root, "repositories"), home: root },
      stopWaitMs: 10,
      onError: () => {},
      async networkGit(input) {
        await gate();
        if (input.operation === "clone")
          git(["clone", "-q", "--bare", origin, input.dest!], input.cwd);
        else if (input.operation === "fetch")
          git(["fetch", "-q", origin, "+refs/heads/*:refs/heads/*"], input.dest!);
        else if (input.operation === "push") {
          if (once("crash-before-push")) {
            current++;
            crashed = true;
            throw new Error("runner process killed");
          }
          git(["push", "-q", origin, input.refspec!], input.cwd);
          log.push("push");
        }
      },
      broker: {
        async start(id) {
          await gate();
          execution = id;
          mkdirSync(join(results.root, id), { mode: 0o750 });
          writeFileSync(join(results.root, id, "events.jsonl"), "", { mode: 0o640 });
          return { alreadyAdmitted: false };
        },
        async stop() {},
        alive: () => true,
      },
      daemon: {
        status,
        async heartbeat() {
          await gate();
          const lease = { runId: command.runId, generation: 1, expiresAt: Date.now() + 60_000 };
          return { leases: [lease], fenced: [] };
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
        async issueRunGrant(runId, { commandId, generation }) {
          await gate();
          return work.issueGrant({ runnerId, runId, commandId, generation }).catch((error) => {
            throw refusal(error);
          });
        },
        sendEvent: async () => (await gate(), { duplicate: false }),
        answers: async () => (await gate(), { answers: [] }),
        async postResult(_runId, _generation, result) {
          await gate();
          posted.push(result);
          log.push("result");
          return { duplicate: false };
        },
        async repositoryCredential(_runId, _generation, access) {
          await gate();
          const expiresAt = Date.now() + 3_600_000;
          return { token: "t", expiresAt, remoteUrl, branch: access === "write" ? "paws/i" : null };
        },
        renewCertificate: async () => status(),
        uploadArtifact: async () => ({ ok: true }),
        uploadTranscript: async (_runId, chunk) => ({
          offset: chunk.offset + Buffer.from(chunk.data, "base64").length,
          duplicate: false,
        }),
        finishTranscript: async () => ({ uri: "transcript" }),
        async uploadBundle(_runId, chunk, token) {
          if (chunk.offset > 0 && once("drop-chunk")) throw new Error("ECONNRESET");
          const receipt = await post<{ offset: number; duplicate: boolean }>(
            "chunks",
            chunk,
            token,
          );
          log.push(`chunk ${chunk.offset}`);
          return receipt;
        },
        async finishBundle(_runId, finish, token) {
          const receipt = await post<bundles.RunBundleReceipt>("finish", finish, token);
          log.push("finish");
          if (once("lose-finish")) throw new Error("socket hang up");
          return receipt;
        },
      },
    });
  }
  const runtimes = [await open()];
  const tick = () =>
    runtimes
      .at(-1)!
      .tick()
      .catch(() => undefined);
  await waitFor(async () => (await tick(), runtimes[0]!.status().active?.phase === "running"));
  const directory = join(results.root, execution);
  writeFileSync(
    join(directory, "candidate.bundle"),
    await Bun.file(join(root, "candidate.bundle")).bytes(),
    { mode: 0o640 },
  );
  appendFileSync(join(directory, "events.jsonl"), '{"type":"progress","text":"done"}\n');
  const outcome = { role: "implementer", stopReason: "end_turn", timedOut: false };
  const flags = { cancelled: false, authRequired: false, agentExited: true, sessionId: "s1" };
  const finish = () =>
    writeFileSync(
      join(directory, "result.json"),
      JSON.stringify({
        executionId: execution,
        commandId: command.id,
        run: { ...outcome, ...flags },
        candidateSha,
      }),
      { mode: 0o640 },
    );
  const receipts = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.runBundle).orderBy(q.t.runBundle.generation)));
  return {
    ...{ command, candidateSha, log, posted, assign, finish, receipts },
    attempts: () => attempts,
    crashed: () => crashed,
    idle: () => !runtimes.at(-1)!.status().active,
    until: (ready: () => boolean | Promise<boolean>) =>
      waitFor(async () => (await tick(), ready()), { timeoutMs: 45_000 }),
    branch: () => git(["for-each-ref", "--format=%(objectname)", "refs/heads/paws/i"], origin),
    async restart() {
      runtimes.push(await open());
    },
    async cleanup() {
      current++;
      for (const runtime of runtimes) await runtime.stop();
    },
  };
}

test.skipIf(!linuxUser)(
  "a dropped chunk, a lost finish and a restart before the push leave one receipt, then the push",
  async () => {
    const f = await fixture(["drop-chunk", "lose-finish", "crash-before-push"]);
    try {
      f.finish();
      await f.until(f.crashed);
      const sent = ["chunk 0", "chunk 524288", "chunk 1048576", "finish"];
      expect(f.log).toEqual([...sent, "finish"]);
      await f.restart();
      await f.until(() => f.posted.length > 0);
      expect(f.log.slice(5)).toEqual([...sent, "push", "result"]);
      const [receipt, ...others] = await f.receipts();
      expect(others).toEqual([]);
      expect(receipt).toMatchObject({
        ...{ status: "ready", kind: "candidate", sequence: 0, generation: 1 },
        ...{ commandId: f.command.id, candidateSha: f.candidateSha },
        outcome: { commandId: f.command.id, account, stopReason: "end_turn" },
      });
      expect(f.branch()).toBe(f.candidateSha);
      expect(f.posted[0]).toMatchObject({ candidateSha: f.candidateSha, account });
    } finally {
      await f.cleanup();
    }
  },
  120_000,
);

test.skipIf(!linuxUser)(
  "a superseded generation cannot hand off or push, and the newer receipt is unchanged",
  async () => {
    const f = await fixture();
    try {
      skew = 2 * 3_600_000;
      const newer = await f.assign(2);
      const grant = { runnerId, runId: newer.runId, commandId: newer.id, generation: 2 };
      const { token } = await work.issueGrant(grant);
      const objects = createFakeRunFileObjects();
      const direct = bundles.createRunBundles({ db, work, objects, key: Buffer.alloc(32, 3) });
      const bytes = randomBytes(100);
      const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      const at = { generation: 2, kind: "candidate" as const, sequence: 0 };
      const access = { runnerId, runId: newer.runId, token };
      await direct.upload(access, { ...at, offset: 0, sha256, data: bytes.toString("base64") });
      await direct.finish(access, {
        ...{ ...at, sizeBytes: 100, sha256, baseSha: newer.repository.baseSha },
        ...{ candidateSha: "c".repeat(40), expectedHead: null },
        outcome: {
          ...{ executionId: "01J00000000000000000000000", commandId: newer.id },
          ...{ role: "implementer", stopReason: "end_turn", timedOut: false, cancelled: false },
          ...{ authRequired: false, agentExited: true },
        },
      });
      const before = await f.receipts();
      f.finish();
      await f.until(() => f.attempts() > 0 && (f.idle() || f.posted.length > 0));
      expect(f.log.filter((entry) => entry !== "result")).toEqual([]);
      expect(f.posted.every((result) => result.candidateSha === undefined)).toBe(true);
      expect(f.branch()).toBe("");
      expect(await f.receipts()).toEqual(before);
    } finally {
      await f.cleanup();
    }
  },
  120_000,
);

test.skipIf(!linuxUser)(
  "against a Paws without the bundle route the runner neither pushes nor reports, and retries",
  async () => {
    const f = await fixture(["no-route"]);
    try {
      f.finish();
      await f.until(() => f.attempts() >= 3);
      expect(f.log).toEqual([]);
      expect(f.posted).toEqual([]);
      expect(f.idle()).toBe(false);
      expect(f.branch()).toBe("");
      expect(await f.receipts()).toEqual([]);
    } finally {
      await f.cleanup();
    }
  },
  120_000,
);
