import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  bindWorkItemRepository,
  getWorkItem,
  insertQueuedItem,
  localAcceptanceSteps,
  openLocalWorkspace,
  saveCheckpoint,
  saveItemDependenciesSteps,
  type Db,
} from "../src/db";
import { itemReadiness } from "../src/intake";
import { createLocalRepositories } from "../src/local-repositories";
import { folderState, gitFeed, gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const actor = { workspaceId: "01JZACCEPTED0000000000000W", userId: "01JZACCEPTED0000000000000U" };
const NEW = "paws/shelf-labels";

let root = "";
let store: Db;
let close: () => Promise<void>;
let folders: ReturnType<typeof createLocalRepositories>;
const opened = (db: Db) =>
  createLocalRepositories({
    store: db,
    root: join(root, "copies"),
    vmProviders: async () => ["host"],
  });
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paws-accepted-")));
  ({ db: store, close } = await tempStore());
  await openLocalWorkspace(store, { ...actor, now: 1 });
  folders = opened(store);
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
}, 60_000);

let made = 0;

async function finishedItem(repository: string, baseSha: string, headSha: string) {
  const id = `item-${++made}`;
  await insertQueuedItem(store, { id, branchName: `paws/${id}`, now: 1 });
  await bindWorkItemRepository(store, id, { owner: repository, repo: "", remoteUrl: "" });
  await saveCheckpoint(store, id, { phase: "verifying", baseSha, wipCommit: headSha });
  await seed(store, (q) =>
    q.orm
      .update(q.t.workItem)
      .set({ state: "completed", acceptedHead: headSha })
      .where(eq(q.t.workItem.id, id)),
  );
  return id;
}

/* Why: A folder with work that its owner hasn't committed, and a change of two commits that passed
 * the checks in Paws.
 */
async function finished(prepare: (path: string) => Promise<unknown> = async () => null) {
  const at = join(root, `case-${++made}`);
  const { path } = await ownersFolder(join(at, `folder-${made}`));
  await prepare(path);
  const base = await gitIn(path, "rev-parse", "master");
  const added = await folders.register({ actor, path, branch: "master", name: null });
  if (!added.ok) throw new Error(`Not registered: ${added.message}`);
  const { id } = added.repository;
  const copy = join(root, "copies", `${id.slice("local:".length)}.git`);
  const checkout = join(at, "checkout");
  await gitIn(root, "clone", "--quiet", copy, checkout);
  const commit = async (name: string, text: string) => {
    mkdirSync(dirname(join(checkout, name)), { recursive: true });
    writeFileSync(join(checkout, name), text);
    await gitIn(checkout, "add", "--all");
    await gitIn(checkout, "commit", "--quiet", `--message=Change ${name}`);
    return gitIn(checkout, "rev-parse", "HEAD");
  };
  await commit("src/labels.txt", "labels\n");
  const head = await commit("src/app.txt", "app with labels\n");
  await gitIn(checkout, "push", "--quiet", copy, `HEAD:refs/heads/paws/work`);
  const itemId = await finishedItem(id, base, head);
  const git = (...args: string[]) => gitIn(path, ...args);
  const before = folderState(path);
  return {
    ...{ at, id, path, copy, checkout, base, head, itemId, git, commit, before },
    // Why: `toMatchObject` writes its matchers into what it compares, and answers can be shared.
    accept: async (
      more: { itemId?: string; newBranch?: string; headSha?: string; baseSha?: string } = {},
      by = folders,
    ) =>
      structuredClone(
        await by.accept(actor, { itemId, baseSha: base, headSha: head, newBranch: NEW, ...more }),
      ),
    unchanged: () => expect(folderState(path)).toEqual(before),
    refs: () => git("for-each-ref", "--format=%(refname:lstrip=2) %(objectname)", "refs/heads"),
    inGit: (...parts: string[]) => join(path, ".git", ...parts),
  };
}
type Change = Awaited<ReturnType<typeof finished>>;

/* Invariant: Names of everything in the folder that is new or not as it was. */
function changed(before: readonly string[], after: readonly string[]): string[] {
  const known = new Set(before);
  const names = new Set(after.filter((line) => !known.has(line)).map((line) => line.split(" ")[0]));
  const left = new Set(after.map((line) => line.split(" ")[0]));
  for (const line of before) if (!left.has(line.split(" ")[0])) names.add(`gone ${line}`);
  return [...names].map(String).sort();
}

const deliveredHead = async (id: string) => (await getWorkItem(store, id))?.deliveredHead;

describe("accepting", () => {
  test("adds one branch, and nothing else in the folder is different", async () => {
    const work = await finished(async (path) => {
      await gitIn(path, "config", "core.logAllRefUpdates", "always");
      await gitIn(path, "branch", "feature/other");
    });
    const status = await work.git("status", "--porcelain=v2", "--branch");
    const at = folderState(work.path);

    expect(await work.accept()).toEqual({ outcome: "accepted", branch: NEW, head: work.head });

    const differs = changed(at, folderState(work.path));
    expect(differs.filter((name) => !name.startsWith("./.git/objects/pack"))).toEqual([
      "./.git/refs/heads",
      "./.git/refs/heads/paws",
      `./.git/refs/heads/${NEW}`,
    ]);
    expect(differs.some((name) => name.startsWith("gone"))).toBe(false);
    expect(await work.git("rev-parse", NEW)).toBe(work.head);
    expect(await work.git("rev-parse", "master")).toBe(work.base);
    expect(await work.git("status", "--porcelain=v2", "--branch")).toBe(status);
    expect(await work.git("fsck", "--strict")).toBe("");
    expect(await deliveredHead(work.itemId)).toBe(work.head);
  });

  test("works while the owner has another branch open, or none", async () => {
    for (const open of [
      ["switch", "--create", "own"],
      ["checkout", "--detach"],
    ]) {
      const work = await finished((path) => gitIn(path, "stash", "--quiet"));
      await work.git(...open, "--quiet");
      const head = readFileSync(work.inGit("HEAD"), "utf8");
      expect(await work.accept()).toMatchObject({ outcome: "accepted" });
      expect(readFileSync(work.inGit("HEAD"), "utf8")).toBe(head);
    }
  });

  test("twice is safe, and another name is refused", async () => {
    const work = await finished();
    const [one, two] = await Promise.all([work.accept(), work.accept()]);
    expect(one).toEqual({ outcome: "accepted", branch: NEW, head: work.head });
    expect(two).toEqual(one);
    // Why: The branch is the owner's now, and they may work on it or remove it.
    await work.git("branch", "--delete", "--force", NEW);
    expect(await work.accept()).toEqual(one);
    expect(await work.accept({ newBranch: "other" })).toMatchObject({ reason: "outdated_review" });
    expect(await work.refs()).toBe(`master ${work.base}`);
  });

  test("starts work that waits for the change", async () => {
    const work = await finished();
    const next = `next-${work.itemId}`;
    await seed(store, (q) =>
      q.orm.insert(q.t.workItem).values({
        ...{ id: next, delegationId: next, title: next, state: "queued" },
        ...{ position: 0, branchName: `paws/${next}`, createdAt: 1 },
      }),
    );
    await store.transaction((q) =>
      saveItemDependenciesSteps(q, next, [{ kind: "item", ref: work.itemId }]),
    );
    expect(await itemReadiness(store, next, "start")).toBe("blocked");
    await work.accept();
    expect(await itemReadiness(store, next, "start")).toBeNull();
  });
});

const zero = "0".repeat(40);
type Refusal = {
  does: (work: Change) => unknown;
  answer: object;
};
const folderSays = (reason: string) => ({ reason: "folder", check: { reason } });
const REFUSALS: Record<string, Refusal> = {
  "the source branch moved": {
    does: ({ git }) => git("commit", "--quiet", "--allow-empty", "--message=Own"),
    answer: { reason: "source_moved" },
  },
  "the source branch is gone": {
    does: ({ git }) => git("branch", "--move", "master", "renamed"),
    answer: folderSays("no_branch"),
  },
  "the name exists": {
    does: ({ git }) => git("branch", NEW),
    answer: { reason: "branch_exists" },
  },
  "the name exists in a packed list": {
    does: async ({ git }) => [await git("branch", NEW), await git("pack-refs", "--all")],
    answer: { reason: "branch_exists" },
  },
  "the name exists in other letters": {
    does: ({ git }) => git("branch", "Paws/Shelf-Labels"),
    answer: { reason: "branch_exists" },
  },
  "a branch has the name of its directory": {
    does: ({ git }) => git("branch", "paws"),
    answer: { reason: "branch_exists" },
  },
  "a branch lies below the name": {
    does: ({ git }) => git("branch", `${NEW}/more`),
    answer: { reason: "branch_exists" },
  },
  "something else has the name of its directory": {
    does: ({ inGit }) => writeFileSync(inGit("refs/heads/paws"), "not a branch\n"),
    answer: { reason: "branch_exists" },
  },
  "the owner is about to start a branch with this name": {
    does: ({ git }) => git("symbolic-ref", "HEAD", `refs/heads/${NEW}`),
    answer: { reason: "branch_exists" },
  },
  "a tag has the name": {
    does: ({ git }) => git("tag", NEW),
    answer: { reason: "branch_exists" },
  },
  "a branch of a remote has the name": {
    does: ({ git, base }) => git("update-ref", `refs/remotes/${NEW}`, base),
    answer: { reason: "branch_exists" },
  },
  "the name points to another branch": {
    does: ({ git }) => git("symbolic-ref", `refs/heads/${NEW}`, "refs/heads/master"),
    answer: { reason: "branch_exists" },
  },
  "the name points to a branch that doesn't exist": {
    does: ({ git }) => git("symbolic-ref", `refs/heads/${NEW}`, "refs/heads/nowhere"),
    answer: { reason: "branch_exists" },
  },
  "the source points to another branch": {
    async does({ git }) {
      await git("branch", "real");
      await git("symbolic-ref", "refs/heads/master", "refs/heads/real");
    },
    answer: folderSays("git_is_a_link"),
  },
  "a directory on the name's path leads outside": {
    does({ at, inGit }) {
      mkdirSync(join(at, "outside"));
      symlinkSync(join(at, "outside"), inGit("refs/heads/paws"));
    },
    answer: folderSays("git_is_a_link"),
  },
  "a directory for the name's history leads outside": {
    does({ at, inGit }) {
      mkdirSync(join(at, "outside"));
      symlinkSync(join(at, "outside"), inGit("logs/refs/heads/paws"));
    },
    answer: folderSays("git_is_a_link"),
  },
  "the source is locked": {
    does: ({ inGit }) => writeFileSync(inGit("refs/heads/master.lock"), ""),
    answer: { reason: "locked", lockFile: ".git/refs/heads/master.lock" },
  },
  "the name is locked": {
    does({ inGit }) {
      mkdirSync(inGit("refs/heads/paws"));
      writeFileSync(inGit(`refs/heads/${NEW}.lock`), "");
    },
    answer: { reason: "locked", lockFile: `.git/refs/heads/${NEW}.lock` },
  },
  "the HEAD of a worktree is a link": {
    does({ at, inGit }) {
      mkdirSync(inGit("worktrees/own"), { recursive: true });
      symlinkSync(join(at, "elsewhere"), inGit("worktrees/own/HEAD"));
    },
    answer: folderSays("git_is_a_link"),
  },
  "a replaced object hides a part of the change": {
    does: async ({ git, base }) =>
      git("replace", base, await git("commit-tree", `${base}^{tree}`, "-m", "Else")),
    answer: folderSays("replaced_objects"),
  },
  "the folder isn't there": {
    does: ({ path }) => renameSync(path, `${path}-moved`),
    answer: folderSays("not_a_repository"),
  },
  "the folder was removed from Paws": {
    does: ({ id }) => folders.remove(actor, id),
    answer: { reason: "folder", check: { message: expect.stringContaining("removed from Paws") } },
  },
  "the item isn't finished": {
    does: ({ itemId }) =>
      seed(store, (q) =>
        q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, itemId)),
      ),
    answer: { reason: "outdated_review" },
  },
};

describe("nothing is written when", () => {
  for (const [name, { does, answer }] of Object.entries(REFUSALS))
    test.concurrent(
      name,
      async () => {
        const work = await finished();
        await does(work);
        const moved = existsSync(work.path) ? work.path : `${work.path}-moved`;
        const before = folderState(moved);
        expect(await work.accept()).toMatchObject({ outcome: "refused", ...answer });
        expect(folderState(moved)).toEqual(before);
        const outside = join(work.at, "outside");
        if (existsSync(outside)) expect(readdirSync(outside)).toEqual([]);
        expect(await deliveredHead(work.itemId)).toBeNull();
      },
      30_000,
    );

  test("the page shows an older version of the change", async () => {
    const work = await finished();
    for (const older of [
      { headSha: await gitIn(work.checkout, "rev-parse", "HEAD~1") },
      { baseSha: zero },
    ])
      expect(await work.accept(older)).toEqual({ outcome: "refused", reason: "outdated_review" });
    work.unchanged();
  });

  test("Git or Paws refuses the name", async () => {
    const work = await finished();
    for (const newBranch of [
      ...["", "-f", "--force", "refs/heads/x", "HEAD", "@", "/x", "x/", "x//y", ".x", "x/.y"],
      ...["x.lock", "x.lock/y", "x..y", "x y", "x~1", "x^", "x:y", "x?", "x*", "x[", "x\\y"],
      ...["FETCH_HEAD", "a".repeat(40), "x\u200bend", "x\u202eend"],
      ...["x@{1}", "x.", "x\ny", "x\u0000", "x\u007f", `x/${"y".repeat(252)}`, "ä".repeat(128)],
    ])
      expect(await work.accept({ newBranch })).toEqual({ outcome: "refused", reason: "bad_name" });
    work.unchanged();
  });

  test("another workspace asks", async () => {
    const work = await finished();
    const input = { itemId: work.itemId, baseSha: work.base, headSha: work.head, newBranch: NEW };
    expect(await folders.accept({ ...actor, workspaceId: "other" }, input)).toMatchObject({
      reason: "outdated_review",
    });
    expect(await folders.change("other", work.itemId)).toBeNull();
    work.unchanged();
  });
});

test("a lock that Git holds for a moment is waited for", async () => {
  const work = await finished();
  const lock = work.inGit("refs/heads/master.lock");
  writeFileSync(lock, "");
  const accepting = work.accept();
  setTimeout(() => rmSync(lock), 600);
  expect(await accepting).toMatchObject({ outcome: "accepted" });
});

test("a lock that Git holds for a moment isn't one that was left behind", async () => {
  const work = await finished();
  const accepted = await work.accept();
  for (const lock of ["master.lock", `${NEW}.lock`].map((name) => work.inGit("refs/heads", name))) {
    writeFileSync(lock, "");
    const answers = Promise.all([
      work.accept(),
      folders.change(actor.workspaceId, work.itemId).then((change) => change?.lockFile),
    ]);
    setTimeout(() => rmSync(lock), 600);
    expect(await answers).toEqual([accepted, null]);
  }
});

test("a name is written the same way whoever typed it", async () => {
  const work = await finished();
  const newBranch = "paws/cafe\u0301";
  expect(await work.accept({ newBranch })).toMatchObject({ branch: "paws/caf\u00e9" });
  expect(await work.accept({ newBranch })).toMatchObject({ outcome: "accepted" });
});

test("whoever may read the folder's commits may read the new ones", async () => {
  const work = await finished((path) => {
    chmodSync(join(path, ".git/objects"), 0o755);
    return Promise.resolve();
  });
  const old = new Set(readdirSync(work.inGit("objects/pack")));
  const mask = process.umask(0o077);
  try {
    expect(await work.accept()).toMatchObject({ outcome: "accepted" });
  } finally {
    process.umask(mask);
  }
  const packs = readdirSync(work.inGit("objects/pack")).filter((name) => !old.has(name));
  expect(packs.length).toBeGreaterThan(0);
  for (const name of packs)
    expect(statSync(work.inGit("objects/pack", name)).mode & 0o777).toBe(0o444);
});

test("a write that Git refuses each time leaves no branch", async () => {
  const work = await finished();
  const settings = readFileSync(work.inGit("config"), "utf8");
  writeFileSync(work.inGit("config"), `${settings}[core]\n\tsharedRepository = 0100\n`);
  expect(await work.accept()).toEqual({ outcome: "refused", reason: "not_writable" });
  writeFileSync(work.inGit("config"), settings);
  expect(await work.refs()).toBe(`master ${work.base}`);
  expect(await work.accept()).toMatchObject({ outcome: "accepted" });
});

// Why: A file's rights don't stop the superuser.
test.skipIf(process.getuid?.() === 0)("a folder that is read-only says so", async () => {
  const work = await finished();
  for (const place of ["objects", "refs/heads"]) {
    chmodSync(work.inGit(place), 0o555);
    expect(await work.accept()).toEqual({ outcome: "refused", reason: "not_writable" });
    chmodSync(work.inGit(place), 0o755);
    expect(await work.refs()).toBe(`master ${work.base}`);
  }
});

test("the owner's settings, hooks and rewrites of addresses take no part", async () => {
  const work = await finished(async (path) => {
    const ran = join(path, "..", "ran");
    const hooks = join(path, ".git/hooks");
    for (const hook of ["reference-transaction", "post-update", "pre-auto-gc"])
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    for (const [key, value] of [
      ["core.hooksPath", hooks],
      ["core.fsmonitor", `touch '${ran}'`],
      ["gc.auto", "1"],
      ["url.file:///nowhere/.insteadOf", "/"],
      ["fetch.bundleURI", "file:///nowhere"],
      ["transfer.fsckObjects", "true"],
      ["receive.denyCurrentBranch", "refuse"],
    ] as const)
      await gitIn(path, "config", key, value);
  });
  expect(await work.accept()).toMatchObject({ outcome: "accepted" });
  expect(existsSync(join(work.at, "ran"))).toBe(false);
});

/* Why: Paws stops after a step, as when the computer turns off. `failing` counts the transactions
 * until then: the first saves the decision, the second stores the receipt.
 */
const stopping = (at: number) =>
  transactions(async (run, seen) => {
    if (seen >= at) throw new Error("Paws stopped");
    return run();
  });

function transactions(each: (run: () => Promise<unknown>, seen: number) => Promise<unknown>): Db {
  let seen = 0;
  return new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return (...args: Parameters<Db["transaction"]>) =>
        each(() => (value as Db["transaction"]).apply(target, args), ++seen);
    },
  });
}

test("a folder that is removed while Paws accepts gets nothing", async () => {
  const work = await finished();
  const removing = transactions(async (run) => {
    const saved = await run();
    await folders.remove(actor, work.id);
    return saved;
  });
  const answer = { ...folderSays("not_a_repository"), outcome: "refused" };
  expect(await work.accept({}, opened(removing))).toMatchObject(answer);
  work.unchanged();
  expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({ accepted: null });
});

describe("after Paws stopped", () => {
  test("between writing and storing, a restart finds the branch", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    expect(await work.git("rev-parse", NEW)).toBe(work.head);
    expect(await deliveredHead(work.itemId)).toBeNull();

    const restarted = opened(store);
    const afterWrite = folderState(work.path);
    const receipt = () => store.run((q) => localAcceptanceSteps(q, work.itemId));
    await Promise.all([restarted.recover(), opened(store).recover()]);
    const accepted = await receipt();
    expect(accepted).toMatchObject({
      branch: NEW,
      headSha: work.head,
      acceptedAt: expect.any(Number),
    });
    await opened(store).recover();
    expect(await deliveredHead(work.itemId)).toBe(work.head);
    expect(await work.refs()).toBe(`master ${work.base}\n${NEW} ${work.head}`);
    expect(await work.accept({}, restarted)).toMatchObject({ outcome: "accepted", branch: NEW });
    expect(await receipt()).toEqual(accepted);
    expect(folderState(work.path)).toEqual(afterWrite);
  });

  test("the owner may have committed on the new branch by then", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    const tree = await work.git("rev-parse", `${NEW}^{tree}`);
    const next = await work.git("commit-tree", tree, "-p", NEW, "-m", "Own");
    await work.git("update-ref", `refs/heads/${NEW}`, next);
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({
      accepted: { branch: NEW, at: expect.any(Number) },
    });
    expect(await work.git("rev-parse", NEW)).toBe(next);
  });

  test("a lock file that Git left behind is named, and stays", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    const lockFile = ".git/refs/heads/master.lock";
    writeFileSync(join(work.path, lockFile), "");
    await folders.recover();
    const view = { accepted: { branch: NEW, at: expect.any(Number) }, lockFile };
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject(view);
    expect(await work.accept()).toMatchObject({ outcome: "accepted", lockFile });
    expect(existsSync(join(work.path, lockFile))).toBe(true);
  });

  test("a new branch that its owner rewrote stays open until they choose", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    const own = await work.git("commit-tree", `${NEW}^{tree}`, "-p", "master", "-m", "Own");
    await work.git("update-ref", `refs/heads/${NEW}`, own);
    await folders.recover();
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({
      accepted: { branch: NEW, at: null },
    });
    expect(await work.accept()).toEqual({ outcome: "refused", reason: "branch_exists" });
    expect(await work.accept({ newBranch: "own-name" })).toMatchObject({ outcome: "accepted" });
    expect(await work.git("rev-parse", NEW)).toBe(own);
  });

  test("a folder that was removed can be added again to find out", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    await folders.remove(actor, work.id);
    expect(await work.accept()).toMatchObject(folderSays("not_a_repository"));
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({
      ...{ accepted: { at: null }, folder: { removed: true }, lockFile: null },
    });
    await folders.register({ actor, path: work.path, branch: "master", name: null });
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({
      ...{ accepted: { at: expect.any(Number) }, folder: { removed: false } },
    });
  });

  test("before writing, the owner may choose again", async () => {
    const work = await finished();
    await seed(store, (q) =>
      q.orm.insert(q.t.localAcceptance).values({
        ...{ itemId: work.itemId, repositoryId: work.id, branch: NEW, baseSha: work.base },
        ...{ headSha: work.head, acceptedBy: actor.userId, requestedAt: 1 },
      }),
    );
    await opened(store).recover();
    work.unchanged();
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({ accepted: null });
    expect(await work.accept({ newBranch: "own-name" })).toMatchObject({ branch: "own-name" });
  });

  test("while the folder is away, the decision stays open", async () => {
    const work = await finished();
    await expect(work.accept({}, opened(stopping(2)))).rejects.toThrow("Paws stopped");
    renameSync(work.path, `${work.path}-away`);
    await folders.recover();
    expect(await folders.change(actor.workspaceId, work.itemId)).toMatchObject({
      accepted: { branch: NEW, at: null },
    });
    expect(await work.accept()).toMatchObject(folderSays("not_a_repository"));
    renameSync(`${work.path}-away`, work.path);
    expect(await work.accept()).toMatchObject({ outcome: "accepted", branch: NEW });
    expect(await deliveredHead(work.itemId)).toBe(work.head);
  });
});

test("a directory that the owner's Git removes meanwhile is no reason to refuse", async () => {
  const work = await finished();
  const dir = work.inGit("refs", "heads", "race");
  const going = new AbortController();
  const tidying = (async () => {
    while (!going.signal.aborted) {
      // Why: Git adds and removes the same directory, so either step may find nothing to do.
      await mkdir(dir).catch(() => {});
      await nextTurn();
      await rmdir(dir).catch(() => {});
      await nextTurn();
    }
  })();
  try {
    for (let round = 0; round < 12; round += 1) {
      const itemId = await finishedItem(work.id, work.base, work.head);
      const newBranch = `race/${round}`;
      expect(await work.accept({ itemId, newBranch })).toMatchObject({ outcome: "accepted" });
      await work.git("update-ref", "-d", `refs/heads/${newBranch}`);
    }
  } finally {
    going.abort();
    await tidying;
  }
}, 60_000);

/* Why: The owner moves the source branch only while the new branch isn't there, in one step of
 * Git's own. So exactly one of the two can come through, whichever is first.
 */
async function races(rounds: number) {
  const work = await finished();
  const tree = await work.git("rev-parse", "master^{tree}");
  const moved = await work.git("commit-tree", tree, "-p", "master", "-m", "Own");
  const seen = { accepted: 0, moved: 0 };
  const alone = performance.now();
  expect(await work.accept()).toMatchObject({ outcome: "accepted" });
  let took = performance.now() - alone;
  let step = 1.1;
  let last: boolean | null = null;
  for (let round = 0; round < rounds; round += 1) {
    const newBranch = `race/${round}`;
    const itemId = await finishedItem(work.id, work.base, work.head);
    const input = { itemId, baseSha: work.base, headSha: work.head, newBranch };
    const began = performance.now();
    const accepting = folders.accept(actor, input);
    // Why: The owner moves the branch a little later each time, from its middle to after its end.
    const from = took * (0.3 + (round % 20) / 20);
    while (performance.now() - began < from) await work.git("rev-parse", "HEAD");
    const own = await gitFeed(
      work.path,
      `start\nverify refs/heads/${newBranch} ${zero}\nupdate refs/heads/master ${moved} ${work.base}\nprepare\ncommit\n`,
      ...["-c", "core.filesRefLockTimeout=-1", "update-ref", "--stdin"],
    ).then(
      () => true,
      () => false,
    );
    const result = await accepting;
    const refs = (await work.refs()).split("\n");
    const left = folderState(work.inGit("refs")).filter((line) => line.includes(".lock"));
    expect(left).toEqual([]);
    if (own) {
      expect(result).toEqual({ outcome: "refused", reason: "source_moved" });
      expect(refs.some((ref) => ref.startsWith(`${newBranch} `))).toBe(false);
      expect(await deliveredHead(itemId)).toBeNull();
      seen.moved += 1;
    } else {
      expect(result).toEqual({ outcome: "accepted", branch: newBranch, head: work.head });
      expect(refs).toContain(`${newBranch} ${work.head}`);
      expect(refs).toContain(`master ${work.base}`);
      seen.accepted += 1;
    }
    await work.git("update-ref", "refs/heads/master", work.base);
    // Why: How long Paws takes changes with the load of the machine, at times many times over. The owner comes later after coming first, and earlier after coming too late. The step grows while the same side keeps coming first, so both keep happening, and is small again after that, so the two stay close.
    step = own === last ? Math.min(step * 1.2, 2) : 1.1;
    took *= own ? step : 1 / step;
    last = own;
  }
  return seen;
}

// Why: Two rows of 20 rounds each go once from early to late. More of them at once take the processors from the tests beside them, which then reach their own limits. PAWS_FOLDER_RACES=200 runs the long check.
test("races against a moving source leave no half result", async () => {
  const rounds = Number(process.env.PAWS_FOLDER_RACES ?? 40);
  const seen = await Promise.all([rounds / 2, rounds / 2].map(races));
  for (const outcome of ["accepted", "moved"] as const)
    expect(seen.reduce((sum, each) => sum + each[outcome], 0)).toBeGreaterThan(rounds / 20);
}, 240_000);

describe("the review", () => {
  test("shows the commits, files and lines, and never where the folder is", async () => {
    const work = await finished();
    const change = await folders.change(actor.workspaceId, work.itemId);
    expect(change).toMatchObject({
      ...{ itemId: work.itemId, baseSha: work.base, headSha: work.head, accepted: null },
      folder: { branch: "master", removed: false },
      suggestedBranch: `paws/${work.itemId}`,
      ...{ commitCount: 2, fileCount: 2 },
      commits: [
        { sha: work.head, subject: "Change src/app.txt" },
        { subject: "Change src/labels.txt" },
      ],
      files: [
        { path: "src/app.txt", added: 1, removed: 1 },
        { path: "src/labels.txt", added: 1, removed: 0 },
      ],
      diff: expect.stringContaining("+app with labels"),
    });
    expect(JSON.stringify(change)).not.toContain(root);
  });

  test("a change can't hide its lines behind its own attributes", async () => {
    const work = await finished();
    await work.commit("hidden.txt", "in plain sight\n");
    const head = await work.commit(".gitattributes", "* -diff\nhidden.txt binary\n");
    await gitIn(work.checkout, "push", "--quiet", work.copy, "HEAD:refs/heads/paws/work");
    for (const to of ["refs/heads/main", "HEAD"])
      await gitIn(work.copy, "update-ref", "--no-deref", to, to === "HEAD" ? head : work.base);
    const itemId = await finishedItem(work.id, work.base, head);
    const change = await folders.change(actor.workspaceId, itemId);
    expect(change?.diff).toContain("+in plain sight");
    expect(change?.files).toContainEqual({ path: "hidden.txt", added: 1, removed: 0 });
  });

  test("a change that is too large still shows its files", async () => {
    const work = await finished();
    const head = await work.commit("large.txt", `${"line of text\n".repeat(120_000)}`);
    await gitIn(work.checkout, "push", "--quiet", work.copy, "HEAD:refs/heads/paws/work");
    const itemId = await finishedItem(work.id, work.base, head);
    const change = await folders.change(actor.workspaceId, itemId);
    expect(change?.diff).toBeNull();
    expect(change?.files).toContainEqual({ path: "large.txt", added: 120_000, removed: 0 });
  });
});
