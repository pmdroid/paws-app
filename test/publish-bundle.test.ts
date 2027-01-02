import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { checkpointRef, repositoryIdOf, systemClock } from "../src/core";
import * as store from "../src/db";
import { createFakeRepositoryAccess, useGitTempDirectory } from "../src/git";
import { publishBundleHandler } from "../src/runner-backend";
import * as bundles from "../src/runner-bundles";
import { RunPublicationSchema, type RunPublication } from "../src/runner-protocol";
import * as commands from "../src/runner-repository-commands";
import { createFakeRunFileObjects } from "../src/run-files";
import { createRunnerWork, type RunnerWork } from "../src/runner-work";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { tempHome } from "./helpers";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

type Kind = "candidate" | "checkpoint" | "failed_run" | "rebase";
const KINDS: Kind[] = ["candidate", "checkpoint", "failed_run", "rebase"];
const BRANCH = "paws/item";
const RUNNER = "runner-1";
const bot = {
  login: "paws[bot]",
  name: "Paws",
  email: "42+paws[bot]@users.noreply.github.com",
};
const BOT = "-c user.name=Paws -c user.email=42+paws[bot]@users.noreply.github.com";
const THEM = "-c user.name=Else -c user.email=else@example.invalid";
const repository = {
  ...{ owner: "fixture", repo: "repository" },
  remoteUrl: "https://github.com/fixture/repository.git",
};
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

let root: string, remote: string, clone: string, temp: string;
let db: store.Db, close: () => Promise<void>, work: RunnerWork;
let objects: ReturnType<typeof createFakeRunFileObjects>, stored: bundles.RunBundles;
let host: ReturnType<typeof createFakeRepositoryAccess>;
let http: ReturnType<typeof bundles.createRunBundlesHttp>;
let itemId: string, base: string, main: string, head: string;
let run: { id: string; commandId: string; token: string };
let rebase: { id: string; token: string };
let beforeChecks: () => Promise<void> | void;
let beforePush: (unpacked: Parameters<bundles.PublicationCheck>[0]) => Promise<void> | void;
let tick = 0;

function git(args: string, cwd = clone): string {
  const date = `${1_700_000_000 + tick++} +0000`;
  const env = {
    ...{ PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" },
    ...{ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  };
  const result = Bun.spawnSync(["sh", "-ec", args], { cwd, env });
  if (result.exitCode !== 0) throw new Error(`${args}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}
const commit = (file: string, as = BOT, text = file) =>
  git(`echo ${text} > ${file} && git add ${file} && git ${as} commit -q -m ${file}
    git rev-parse HEAD`);
const tipOf = (kind: Kind) => {
  const ref = kind === "checkpoint" ? checkpointRef(BRANCH) : `refs/heads/${BRANCH}`;
  return git(`git rev-parse --verify -q ${ref} || true`, remote);
};
const pushes = () => readFileSync(join(remote, "pushes"), "utf8").split("\n").length - 1;

beforeEach(async () => {
  root = tempHome();
  [remote, clone, temp] = ["remote", "clone", "temp"].map((name) => join(root, name)) as [
    ...[string, string, string],
  ];
  mkdirSync(temp);
  useGitTempDirectory(temp);
  git(`git init -q --bare -b main ${remote} && git init -q -b main ${clone}`, root);
  writeFileSync(join(remote, "pushes"), "");
  writeFileSync(
    join(remote, "hooks/post-receive"),
    `#!/bin/sh\ncat > /dev/null\necho push >> '${join(remote, "pushes")}'\n`,
    { mode: 0o755 },
  );
  base = commit("base", THEM);
  git(`git switch -q -c ${BRANCH}`);
  head = commit("work");
  git("git switch -q main");
  main = commit("newer", THEM);
  git(`git push -q ${remote} main ${BRANCH} && : > ${join(remote, "pushes")}`);

  ({ db, close } = await tempStore());
  const now = Date.now();
  const user = { id: workspaceId(), linearUserId: "owner", name: "Owner", email: "owner@x.y" };
  const ownerUserId = await store.putWorkspaceUser(db, user);
  const tokenHash = workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now));
  const { id: workspace } = await store.consumeWorkspaceBootstrap(db, {
    ...{ id: workspaceId(), organizationId: "org", name: "Org", userId: ownerUserId },
    ...{ tokenHash, now },
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.runner).values({
      ...{ id: RUNNER, workspaceId: workspace, ownerUserId, name: "box", status: "active" },
      ...{ createdAt: now, lastSeenAt: now },
    }),
  );
  await seed(db, (q) =>
    q.orm
      .insert(q.t.workspaceRepository)
      .values({ workspaceId: workspace, repository: "fixture/repository", teamId: "team" }),
  );
  const item = await store.insertQueuedItem(db, { id: "item", now, sessionKey: "session" });
  itemId = item.id;
  const started = await store.beginImplementRun(db, itemId, now);
  await store.recordLinearInstallation(db, {
    ...{ organizationId: "org", oauthClientId: "app", appUserId: "app-user" },
    ...{ sessionId: "session", teamId: "team", observedAtMs: now },
  });
  await store.bindLinearSessionTask(db, "session", item.delegationId, { actorId: "org" });
  await store.bindWorkItemRepository(db, itemId, repository);
  await setItem({ branchName: BRANCH });
  work = createRunnerWork({ store: db, eventKey: Buffer.alloc(32, 7) });
  const commandId = workspaceId();
  await work.assign({
    ...{ id: commandId, runnerId: RUNNER, workspaceId: workspace, itemId, type: "run" },
    ...{ issuedAt: now, expiresAt: now + 300_000, runId: started.run.id, generation: 1 },
    ...{ repository: { id: repositoryIdOf(repository), baseSha: head }, prompt: "Fix" },
    ...{ profile: { agent: "claude", model: "scripted" }, commitPolicy: { bot, credit: null } },
    inputFiles: [
      { id: 0, path: "secret", mimeType: "text/plain", sizeBytes: 1, sha256: "0".repeat(64) },
    ],
  });
  const at = { runnerId: RUNNER, runId: started.run.id, commandId, generation: 1 };
  run = { id: started.run.id, commandId, token: (await work.issueGrant(at)).token };
  rebase = await commandRebase(workspace);
  objects = createFakeRunFileObjects();
  stored = bundles.createRunBundles({ db, work, objects, key: randomBytes(32) });
  http = bundles.createRunBundlesHttp(stored);
  host = createFakeRepositoryAccess({ "fixture/repository": remote });
  beforeChecks = beforePush = () => {};
});
afterEach(async () => {
  useGitTempDirectory(null);
  await close();
  rmSync(root, { recursive: true, force: true });
});

const setItem = (values: object) =>
  seed(db, (q) => q.orm.update(q.t.workItem).set(values).where(eq(q.t.workItem.id, itemId)));
const expired = { state: "expired", grantHash: null, grantExpiresAt: null } as const;
const setBundle = (id: string, values: object) =>
  seed(db, (q) => q.orm.update(q.t.runBundle).set(values).where(eq(q.t.runBundle.id, id)));

async function commandRebase(workspace: string) {
  const now = Date.now();
  const id = await commands.enqueueRepositoryCommand(db, {
    ...{
      runnerId: RUNNER,
      workspaceId: workspace,
      itemId,
      repository: repositoryIdOf(repository),
      bot,
    },
    ...{ branch: BRANCH, head, main, expiresAt: now + 300_000 },
  });
  await commands.deliverRepositoryCommands(db, RUNNER, now, 10);
  const input = { runnerId: RUNNER, commandId: id };
  return { id, token: (await commands.issueRepositoryCommandGrant(db, input, now)).token };
}

const pathOf = (kind: Kind) =>
  kind === "rebase" ? `/v1/repository-commands/${rebase.id}` : `/v1/runs/${run.id}`;
async function call(kind: Kind, path: string, body?: unknown, address = pathOf(kind)) {
  const { token } = kind === "rebase" ? rebase : run;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const url = `https://paws.invalid${address}/bundles/${path}`;
  const init = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
  const response = (await http(new Request(url, { headers, ...init }), RUNNER))!;
  return { status: response.status, body: (await response.json()) as { id: string } };
}

const work1 = (kind: Kind) => {
  if (kind !== "rebase") {
    git(`git switch -q --detach ${head}`);
    return commit(kind);
  }
  git(`git switch -q --detach ${main}`);
  return commit("work");
};

async function handOver(
  kind: Kind,
  sha: string,
  options: { sequence?: number; from?: string; bytes?: Uint8Array; finish?: object } = {},
) {
  const from = options.from ?? (kind === "rebase" ? main : head);
  git(`git update-ref refs/heads/handed ${sha} && git bundle create -q ../b ${from}..handed`);
  const bytes = options.bytes ?? readFileSync(join(root, "b"));
  const at = {
    ...{ kind, sequence: options.sequence ?? 0 },
    ...(kind === "rebase" ? {} : { generation: 1 }),
  };
  const data = Buffer.from(bytes).toString("base64");
  await call(kind, "chunks", { ...at, offset: 0, sha256: digest(bytes), data });
  const outcome = {
    ...{ executionId: "01J00000000000000000000000", commandId: run.commandId },
    ...{ role: "implementer", stopReason: "end_turn", sessionId: "session-1" },
    ...{ timedOut: false, cancelled: false, authRequired: false, agentExited: false },
  };
  const finished = await call(kind, "finish", {
    ...{ ...at, sizeBytes: bytes.length, sha256: digest(bytes), candidateSha: sha },
    baseSha: kind === "rebase" ? main : head,
    ...(kind === "rebase" ? {} : { outcome: kind === "candidate" ? outcome : null }),
    ...options.finish,
  });
  expect(finished.status).toBe(200);
  return finished.body.id;
}

async function answer(kind: Kind, id: string): Promise<RunPublication> {
  const read = await call(kind, `${id}/publication`);
  expect(read).toMatchObject({ status: 200 });
  return RunPublicationSchema.parse(read.body);
}

// Why: A candidate that was not published ends its lost run, and with it the runner's access.
const saved = async (id: string) =>
  (await db.run((q) => store.runBundleSteps(q, { id })))!.publication as RunPublication;

const handler = () =>
  publishBundleHandler(
    db,
    async (row, publication) => {
      const receipt = (await stored.receipt(row.id, row.workspaceId))!;
      await bundles.publishStoredBundle(receipt, {
        ...{ bundles: stored, access: host, ...publication },
        async beforePush(unpacked) {
          await beforeChecks();
          await publication.beforePush(unpacked);
          await beforePush(unpacked);
        },
      });
    },
    (q, runId, workspace) => work.scopeSteps(q, runId, workspace),
  );

async function publish(receiptId: string, claimed: () => boolean = () => true) {
  const context: store.JobContext = {
    signal: new AbortController().signal,
    isCurrent: async () => claimed(),
    // oxlint-disable-next-line require-yield
    *isCurrentSteps() {
      return claimed();
    },
    extendLease: async () => claimed(),
  };
  const job = { id: -1, attempts: 1, payload: { receiptId } } as unknown as store.Job;
  await handler()(job, context);
  expect(readdirSync(temp)).toEqual([]);
}
const theirs = (kind: Kind) => {
  const ref = kind === "checkpoint" ? checkpointRef(BRANCH) : `refs/heads/${BRANCH}`;
  git(`git ${THEM} switch -q --detach ${head}`);
  const sha = commit("theirs", THEM);
  git(`git push -q -f ${remote} ${sha}:${ref} && : > ${join(remote, "pushes")}`);
  return sha;
};

test.each(KINDS)("a %s is pushed once, also when Paws stops at any point", async (kind) => {
  const sha = work1(kind);
  const id = await handOver(kind, sha);
  expect(await answer(kind, id)).toEqual({ state: "waiting" });

  const stopped = publish(id, () => pushes() === 0);
  await stopped;
  expect(tipOf(kind)).toBe(sha);
  expect(await answer(kind, id)).toEqual({ state: "waiting" });

  await publish(id);
  await publish(id);
  expect(await answer(kind, id)).toEqual({ state: "published", head: sha });
  expect(pushes()).toBe(1);
});

test.each(KINDS)("a %s never overwrites a branch that moved", async (kind) => {
  const moved = theirs(kind);
  const id = await handOver(kind, work1(kind));
  await publish(id);
  expect(kind === "candidate" ? await saved(id) : await answer(kind, id)).toEqual({
    ...{ state: "moved", head: moved },
  });
  expect(tipOf(kind)).toBe(moved);
  expect(pushes()).toBe(0);
});

test.each(KINDS)("a %s loses to a branch that moves after the checks", async (kind) => {
  const id = await handOver(kind, work1(kind));
  let raced = "";
  beforePush = () => {
    raced = theirs(kind);
  };
  await publish(id);
  expect(await saved(id)).toEqual({ state: "moved", head: raced });
  expect(tipOf(kind)).toBe(raced);
  expect(pushes()).toBe(0);
});

test("a run goes on from the head of its moved answer, and only with that work in it", async () => {
  const lone = work1("failed_run");
  const moved = theirs("failed_run");
  await publish(await handOver("failed_run", lone));
  const again = await handOver("failed_run", lone, { sequence: 1 });
  await publish(again);
  expect(await answer("failed_run", again)).toEqual({ state: "moved", head: moved });

  git(`git switch -q --detach ${moved}`);
  const onTop = commit("replayed");
  const third = await handOver("failed_run", onTop, { sequence: 2, from: moved });
  await publish(third);
  expect(await answer("failed_run", third)).toEqual({ state: "published", head: onTop });
  expect(pushes()).toBe(1);

  git(`git switch -q --detach ${onTop}`);
  const later = commit("later");
  const fourth = await handOver("failed_run", later, { sequence: 3 });
  await publish(fourth);
  expect(await answer("failed_run", fourth)).toEqual({ state: "published", head: later });
});

test("commits of a main that moved on are not the agent's", async () => {
  git(`git switch -q main`);
  const shipped = commit("shipped", THEM);
  git(`git push -q ${remote} main && : > ${join(remote, "pushes")}`);
  git(`git switch -q --detach ${head} && git ${BOT} merge -q --no-ff -m merge ${shipped}`);
  const sha = commit("done");
  const id = await handOver("failed_run", sha);
  await publish(id);
  expect(await answer("failed_run", id)).toEqual({ state: "published", head: sha });
});

const WRONG_AUTHOR = {
  attribution: { kind: "author", commits: [expect.stringMatching(/^[a-f0-9]{40}$/)] },
};
const refusedAs = (reason: string, rejected = {}) =>
  ({
    ...{ state: "refused", reason, message: expect.any(String) },
    ...rejected,
  }) as unknown as RunPublication;

test("each fault in a bundle is refused with its own reason", async () => {
  const checkout = (at: string) => git(`git switch -q --detach ${at}`);
  const faults: [string, () => Promise<string>][] = [
    [
      "wrong_author",
      async () => (checkout(head), handOver("checkpoint", commit("odd", THEM), { sequence: 0 })),
    ],
    [
      "private_files",
      async () => {
        checkout(head);
        commit("secret");
        git(`git rm -q secret && git ${BOT} commit -q -m clean`);
        return handOver("checkpoint", git("git rev-parse HEAD"), { sequence: 1 });
      },
    ],
    [
      "unrelated_history",
      async () => {
        git("git switch -q --orphan lone");
        return handOver("checkpoint", commit("alone"), { sequence: 2 });
      },
    ],
    [
      "damaged_bundle",
      async () => (
        checkout(head),
        handOver("checkpoint", commit("torn"), { sequence: 3, bytes: randomBytes(99) })
      ),
    ],
    [
      "damaged_bundle",
      async () => (
        checkout(head),
        handOver("checkpoint", commit("other"), { sequence: 4, finish: { candidateSha: base } })
      ),
    ],
    [
      "damaged_bundle",
      async () => {
        checkout(head);
        const id = await handOver("checkpoint", commit("tampered"), { sequence: 5 });
        const name = [...objects.objects.keys()].find((key) => key.includes(id))!;
        objects.objects.set(name, randomBytes(99));
        return id;
      },
    ],
    [
      "unrelated_history",
      async () => {
        checkout(head);
        return handOver("checkpoint", commit("based"), { sequence: 6, finish: { baseSha: base } });
      },
    ],
  ];
  for (const [reason, make] of faults) {
    const id = await make();
    await publish(id);
    const rejected = reason === "wrong_author" ? WRONG_AUTHOR : {};
    expect(await answer("checkpoint", id)).toEqual(refusedAs(reason, rejected));
  }
  expect(pushes()).toBe(0);
  expect(tipOf("checkpoint")).toBe("");
});

/* Why: The same run, for a folder that the owner registered. */
const FOLDER = "local:01JZF00000000000000000000F";
async function handOverAs(kind: Kind, target: string, startedAt: string) {
  const checkpoint = { phase: "running", wipCommit: head, baseSha: startedAt } as const;
  await db.run((q) => store.saveCheckpointSteps(q, itemId, checkpoint));
  const id = await handOver(kind, work1(kind));
  if (target !== FOLDER) return id;
  await setBundle(id, { repository: target });
  await db.run(function* (q) {
    const at = eq(q.t.runnerCommand.id, run.commandId);
    const rows = yield* q.all(q.orm.select().from(q.t.runnerCommand).where(at));
    const envelope = rows[0]!.envelope as { payload: { repository: { id: string } } };
    envelope.payload.repository.id = target;
    yield* q.exec(q.orm.update(q.t.runnerCommand).set({ envelope }).where(at));
  });
  host = createFakeRepositoryAccess({ [target]: remote });
  return id;
}
const RUNS = KINDS.filter((kind) => kind !== "rebase");

test.each(RUNS)(
  "a folder's %s must build on the commit that the work started from",
  async (kind) => {
    const id = await handOverAs(kind, FOLDER, main);
    await publish(id);
    expect(await saved(id)).toEqual(refusedAs("unrelated_history"));
    expect(pushes()).toBe(0);
  },
);

test.each(RUNS)("a folder's %s that builds on its first commit is taken", async (kind) => {
  await publish(await handOverAs(kind, FOLDER, base));
  expect(pushes()).toBe(1);
});

test.each(RUNS)(
  "a %s for a host's repository may start from another commit than before",
  async (kind) => {
    await publish(await handOverAs(kind, "fixture/repository", main));
    expect(pushes()).toBe(1);
  },
);

test.each(KINDS)("a %s whose work ended after the upload is not pushed", async (kind) => {
  const id = await handOver(kind, work1(kind));
  if (kind === "rebase")
    await seed(db, (q) => q.orm.update(q.t.runnerRepositoryCommand).set(expired));
  else await seed(db, (q) => q.orm.update(q.t.runnerWork).set({ generation: 2 }));
  await publish(id);
  expect(await saved(id)).toEqual(refusedAs("no_longer_current"));
  expect(pushes()).toBe(0);
});

test.each(KINDS)("a %s cancelled during the checks is not pushed", async (kind) => {
  const id = await handOver(kind, work1(kind));
  beforeChecks = () => setItem({ cancelRequested: 1 });
  await publish(id);
  expect(await saved(id)).toEqual(refusedAs("no_longer_current"));
  expect(pushes()).toBe(0);
});

const stops: [string, () => Promise<unknown>][] = [
  ["paused", () => seed(db, (q) => q.orm.update(q.t.run).set({ status: "ended" }))],
  ["being cancelled", () => setItem({ cancelRequested: 1 })],
  ["cancelled", () => setItem({ state: "cancelled", cancelRequested: 1 })],
];
const pendingCheckpoint = async (expiresAt = Date.now() + 60_000) => {
  const { workspaceId: workspace } = (await db.run((q) =>
    store.runnerWorkAssignmentSteps(q, run.id),
  ))!;
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerCommand).values({
      ...{ id: workspaceId(), runnerId: RUNNER, workspaceId: workspace, runId: run.id },
      ...{ generation: 1, kind: "checkpoint", expiresAt, createdAt: Date.now() },
      envelope: { keyId: "k", payload: "p", signature: "s" },
    }),
  );
};

test.each(stops)("the final checkpoint of a task that is %s is saved", async (_name, stop) => {
  const sha = work1("checkpoint");
  await pendingCheckpoint();
  await stop();
  const id = await handOver("checkpoint", sha);
  await publish(id);
  expect(await answer("checkpoint", id)).toEqual({ state: "published", head: sha });
  expect(tipOf("checkpoint")).toBe(sha);
});

test("a stop saves only a checkpoint, only while it is wanted, and only on a free branch", async () => {
  const candidate = await handOver("failed_run", work1("failed_run"));
  const late = await handOver("checkpoint", work1("checkpoint"));
  await setItem({ cancelRequested: 1 });
  await pendingCheckpoint(Date.now() - 1);
  await publish(late);
  expect(await saved(late)).toEqual(refusedAs("no_longer_current"));

  await pendingCheckpoint();
  await publish(candidate);
  expect(await saved(candidate)).toEqual(refusedAs("no_longer_current"));

  const held = await handOver("checkpoint", commit("held"), { sequence: 1 });
  const other = await store.insertQueuedItem(db, { id: "other", now: Date.now() });
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ branchName: BRANCH }).where(eq(q.t.workItem.id, other.id)),
  );
  await publish(held);
  expect(await saved(held)).toEqual(refusedAs("no_longer_current"));
  expect(pushes()).toBe(0);
});

test("a checkpoint that comes late never replaces a newer one", async () => {
  const older = await handOver("checkpoint", work1("checkpoint"));
  const sha = commit("newest");
  const newer = await handOver("checkpoint", sha, { sequence: 1 });
  await publish(newer);
  await publish(older);
  expect(await answer("checkpoint", newer)).toEqual({ state: "published", head: sha });
  expect(await saved(older)).toEqual(refusedAs("no_longer_current"));
  expect(tipOf("checkpoint")).toBe(sha);
});

test.each(KINDS)("a %s receipt naming another repository is refused", async (kind) => {
  const id = await handOver(kind, work1(kind));
  await setBundle(id, { repository: "fixture/other" });
  await publish(id);
  expect(await saved(id)).toEqual(refusedAs("no_longer_current"));
  expect(host.calls).toEqual([]);
  expect(pushes()).toBe(0);
});

test("a rebase is pushed only on the command's main, with the same change, by Paws", async () => {
  const faults: [string, () => string][] = [
    ["unrelated_history", () => (git(`git switch -q --detach ${base}`), commit("work"))],
    ["unrelated_history", () => (git(`git switch -q --detach ${main}`), commit("work", BOT, "x"))],
    ["wrong_author", () => (git(`git switch -q --detach ${main}`), commit("work", THEM))],
  ];
  for (const [sequence, [reason, make]] of faults.entries()) {
    const id = await handOver("rebase", make(), { sequence, from: base });
    await publish(id);
    expect(await answer("rebase", id)).toEqual(refusedAs(reason));
  }
  expect(tipOf("rebase")).toBe(head);
  expect(pushes()).toBe(0);
});

test("a restarted runner hands its rebase over again without a second push", async () => {
  const first = work1("rebase");
  const id = await handOver("rebase", first);
  expect(await handOver("rebase", first)).toBe(id);
  await publish(id);
  git(`git switch -q --detach ${main}`);
  const second = await handOver("rebase", commit("work"), { sequence: 1 });
  await publish(second);
  expect(await answer("rebase", second)).toEqual({ state: "published", head: first });
  expect(pushes()).toBe(1);
});

test("a host without an answer keeps the bundle waiting, and other failures end after a few tries", async () => {
  const id = await handOver("failed_run", work1("failed_run"));
  const loop = new store.JobLoop(db, systemClock);
  loop.register(bundles.PUBLISH_BUNDLE_JOB, handler());
  const queue = bundles.PUBLISH_BUNDLE_JOB;
  await store.enqueueJobOnce(db, { queue, jobKey: "publish", payload: { receiptId: id } });
  const attempt = async () => {
    await seed(db, (q) => q.orm.update(q.t.job).set({ runAt: 0 }).where(eq(q.t.job.queue, queue)));
    const before = Date.now();
    await loop.tick([queue]);
    const job = (await store.listJobs(db)).find((row) => row.queue === queue)!;
    return { status: job.status, attempts: job.attempts, wait: job.runAt - before };
  };
  host.answers.write = { state: "unavailable", message: "later", retryAt: Date.now() + 600_000 };
  for (let n = 0; n < 12; n++) {
    const { status, attempts, wait } = await attempt();
    expect({ status, attempts }).toEqual({ status: "pending", attempts: 0 });
    expect(wait).toBeGreaterThan(500_000);
  }
  expect(await answer("failed_run", id)).toEqual({ state: "waiting" });

  host.answers = {};
  beforePush = () => {
    throw new Error("the disk is odd");
  };
  for (let n = 1; n <= 5; n++) expect(await attempt()).toMatchObject({ attempts: n });
  expect(await answer("failed_run", id)).toEqual({ state: "waiting" });
  expect(await attempt()).toMatchObject({ status: "done" });
  expect(await answer("failed_run", id)).toEqual(refusedAs("host_refused"));

  const next = await handOver("failed_run", work1("failed_run"), { sequence: 1 });
  host.answers.write = { state: "refused", message: "no access" };
  await publish(next);
  expect(await answer("failed_run", next)).toEqual({
    ...{ state: "refused", reason: "host_refused", message: "no access" },
  });
});

test("commits that Paws can't stage for the push are refused at once", async () => {
  const id = await handOver("failed_run", work1("failed_run"));
  beforePush = async (unpacked) => {
    await unpacked.git(["update-ref", "-d", "refs/paws/stored-bundle"]);
  };
  await publish(id);
  expect(await answer("failed_run", id)).toEqual(refusedAs("host_refused"));
  expect(pushes()).toBe(0);
});

test("a bundle is read and written only under its own address", async () => {
  const id = await handOver("rebase", work1("rebase"));
  const other = await handOver("checkpoint", work1("checkpoint"));
  expect((await call("checkpoint", `${id}/publication`)).status).not.toBe(200);
  expect((await call("rebase", `${other}/publication`)).status).not.toBe(200);
  const chunk = {
    kind: "rebase",
    sequence: 1,
    offset: 0,
    sha256: digest(randomBytes(1)),
    data: "",
  };
  expect((await call("checkpoint", "chunks", chunk)).status).not.toBe(200);
  const bare = new Request(`https://paws.invalid${pathOf("rebase")}/bundles/${id}/publication`);
  expect((await http(bare, RUNNER))!.status).not.toBe(200);
});

test("a rebase upload is reclaimed once its command is over", async () => {
  await handOver("rebase", work1("rebase"));
  const at = { kind: "rebase", sequence: 1, offset: 0 };
  const data = Buffer.from("part").toString("base64");
  const part = { ...at, sha256: digest(Buffer.from("part")), data };
  expect((await call("rebase", "chunks", part)).status).toBe(200);
  expect(await stored.prune()).toBe(0);
  await seed(db, (q) => q.orm.update(q.t.runnerRepositoryCommand).set(expired));
  expect(await stored.prune()).toBe(1);
});
