import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkpointRef, type RepositoryId } from "../src/core";
import { openLocalWorkspace, type Db } from "../src/db";
import { createLocalRepositories } from "../src/local-repositories";
import { answerForFailure, checkRunHistory, publishStoredBundle } from "../src/runner-bundles";
import { folderState, gitFeed, gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";

const actor = { workspaceId: "01JZRETURNED0000000000000W", userId: "01JZRETURNED0000000000000U" };
const BRANCH = "paws/item";

let root = "";
let store: Db;
let close: () => Promise<void>;
let folders: ReturnType<typeof createLocalRepositories>;
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paws-returned-")));
  ({ db: store, close } = await tempStore());
  await openLocalWorkspace(store, { ...actor, now: 1 });
  folders = createLocalRepositories({
    store,
    root: join(root, "copies"),
    vmProviders: async () => ["host"],
  });
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

let made = 0;
async function started() {
  const at = join(root, `case-${++made}`);
  const folder = await ownersFolder(join(at, `folder-${made}`));
  const added = await folders.register({ actor, path: folder.path, branch: null, name: null });
  if (!added.ok) throw new Error(`Not registered: ${added.message}`);
  const id: RepositoryId = added.repository.id;
  const copy = join(root, "copies", `${id.slice("local:".length)}.git`);
  const checkout = join(at, "checkout");
  await gitIn(root, "clone", "--quiet", copy, checkout);
  const before = folderState(folder.path);
  return {
    ...{ id, copy, checkout, folder, base: folder.head },
    unchanged: () => expect(folderState(folder.path)).toEqual(before),
    async commit(name: string) {
      appendFileSync(join(checkout, name), `${name}\n`);
      await gitIn(checkout, "add", "--all");
      await gitIn(checkout, "commit", "--quiet", `--message=${name}`);
      return gitIn(checkout, "rev-parse", "HEAD");
    },
    async bundle(head: string, without: string | null = folder.head) {
      await gitIn(checkout, "update-ref", "refs/heads/handed", head);
      const path = join(at, "handed.bundle");
      const range = without === null ? ["handed"] : ["handed", `^${without}`];
      await gitIn(checkout, "bundle", "create", "--quiet", path, ...range);
      return readFileSync(path);
    },
    refs: async () =>
      (await gitIn(copy, "for-each-ref", "--format=%(refname) %(objectname)")).split("\n"),
    has: (sha: string) =>
      gitIn(copy, "cat-file", "-e", sha).then(
        () => true,
        () => false,
      ),
  };
}
type Work = Awaited<ReturnType<typeof started>>;

function handBack(
  work: Work,
  head: string,
  bytes: Uint8Array,
  { ref = BRANCH, from = work.base, meanwhile = async (): Promise<unknown> => null } = {},
) {
  const receipt = {
    ...{ id: "bundle", itemId: "item", runId: "run", commandId: "command", workspaceId: "ws" },
    ...{ kind: "candidate" as const, generation: 1, sequence: 1, keyId: "key", outcome: null },
    ...{ repository: work.id, baseSha: from, candidateSha: head, publication: null },
    ...{ sizeBytes: bytes.length, sha256: "0".repeat(64), createdAt: 0, readyAt: 0 },
    ...{ expectedHead: null, reservedAt: 0 },
  };
  return publishStoredBundle(receipt, {
    bundles: {
      async *read() {
        yield Buffer.from(bytes);
      },
    },
    ...{ access: folders.access, repository: work.id, ref },
    allowed: { absent: true, heads: [from] },
    async beforePush(unpacked) {
      const rules = { policy: undefined, privateFiles: [] };
      await checkRunHistory(unpacked, { head, bases: [from], ...rules });
      await meanwhile();
    },
    keep: (commits) => folders.returned.keep(work.id, commits),
  });
}

test("commits that come back stay in Paws' copy, and the folder is not touched", async () => {
  const work = await started();
  await work.commit("one");
  const head = await work.commit("two");
  const bytes = await work.bundle(head);

  expect(await handBack(work, head, bytes)).toEqual({ ref: BRANCH, head });
  expect(await handBack(work, head, bytes)).toEqual({ ref: BRANCH, head });
  expect(await work.refs()).toEqual([
    `refs/heads/main ${work.base}`,
    `refs/heads/${BRANCH} ${head}`,
    `refs/paws/copied/${work.base} ${work.base}`,
    `refs/paws/returned/${head} ${head}`,
  ]);
  const change = { baseSha: work.base, headSha: head };
  expect(await folders.returned.check(work.id, change)).toEqual({ state: "ready", ...change });
  work.unchanged();
});

test("a checkpoint follows the one before it, and a new VM can fetch it by its name", async () => {
  const work = await started();
  const hidden = checkpointRef(BRANCH);
  const first = await work.commit("first");
  await handBack(work, first, await work.bundle(first), { ref: hidden });
  const second = await work.commit("second");
  await handBack(work, second, await work.bundle(second, first), { ref: hidden, from: first });
  const listed = await gitIn(work.checkout, "ls-remote", work.copy, "refs/paws/*");
  expect(listed).toBe(`${second}\t${hidden}`);
  const change = { baseSha: work.base, headSha: second };
  expect(await folders.returned.check(work.id, change)).toEqual({ state: "ready", ...change });
});

test("the owner's newer commits, or a rewritten branch, change nothing for work that started before", async () => {
  const work = await started();
  const head = await work.commit("work");
  await gitIn(work.folder.path, "commit", "--quiet", "--amend", "--message=Rewritten");
  const read = await folders.refresh(work.id);
  expect(read).toMatchObject({ usable: true });
  const now = await gitIn(work.folder.path, "rev-parse", "HEAD");
  expect(await gitIn(work.copy, "rev-parse", "main")).toBe(now);

  await handBack(work, head, await work.bundle(head));
  const change = { baseSha: work.base, headSha: head };
  expect(await folders.returned.check(work.id, change)).toEqual({ state: "ready", ...change });
  expect(await gitIn(work.copy, "rev-parse", "main")).toBe(now);
});

test("work that goes on starts at the newest commit of the owner that it holds", async () => {
  const work = await started();
  const owner = async (...args: string[]) => {
    await gitIn(work.folder.path, "commit", "--quiet", ...args);
    await folders.refresh(work.id);
    return gitIn(work.folder.path, "rev-parse", "HEAD");
  };
  const bringIn = async (commit: string) => {
    await gitIn(work.checkout, "fetch", "--quiet", work.copy, "main");
    await gitIn(work.checkout, "merge", "--quiet", "--no-edit", commit);
    const merged = await gitIn(work.checkout, "rev-parse", "HEAD");
    const bundle = join(work.checkout, `.git/${merged}`);
    await gitIn(work.checkout, "bundle", "create", "--quiet", bundle, "HEAD");
    await gitIn(work.copy, "fetch", "--quiet", bundle, `HEAD:refs/paws/returned/${merged}`);
    return merged;
  };
  const start = (headSha: string, baseSha = work.base) =>
    folders.returned.start(work.id, { baseSha, headSha });

  const first = await work.commit("work");
  await handBack(work, first, await work.bundle(first));
  expect(await start(first)).toBe(work.base);
  const newer = await owner("--allow-empty", "--message=Newer");
  expect(await start(first)).toBe(work.base);
  const second = await bringIn(newer);
  expect(await start(second)).toBe(newer);
  // Invariant: The owner goes on while the work runs, and the work holds only the commit before.
  await owner("--allow-empty", "--message=Newest");
  expect(await start(second)).toBe(newer);
  expect(await start(second, newer)).toBe(newer);

  // Invariant: After the owner rewrites the branch, the work starts there only once it holds all of it.
  const rewritten = await owner("--allow-empty", "--amend", "--message=Rewritten");
  await gitIn(work.folder.path, "reset", "--quiet", "--soft", work.base);
  const other = await owner("--allow-empty", "--message=Another");
  expect(other).not.toBe(rewritten);
  expect(await start(second, newer)).toBe(newer);
  expect(await start(await bringIn(other), newer)).toBe(other);
  expect(await start("f".repeat(40), newer)).toBe(newer);
});

/* Why: A pack without one file of the commit, under the header that Git writes. */
async function withoutFile(work: Work, head: string): Promise<Uint8Array> {
  const blob = await gitIn(work.checkout, "rev-parse", `${head}:work`);
  const objects = (await gitIn(work.checkout, "rev-list", "--objects", `${work.base}..${head}`))
    .split("\n")
    .map((line) => line.split(" ")[0]!)
    .filter((object) => object !== blob);
  const name = join(work.checkout, ".git/short");
  const key = await gitFeed(work.checkout, `${objects.join("\n")}\n`, "pack-objects", "-q", name);
  const header = `# v2 git bundle\n-${work.base} First\n${head} refs/heads/handed\n\n`;
  return Buffer.concat([Buffer.from(header), readFileSync(`${name}-${key}.pack`)]);
}

/* Security: A tree that holds `.git` would write into the repository that checks it out. */
async function withForbiddenTree(work: Work): Promise<string> {
  const blob = await gitFeed(work.checkout, "x", "hash-object", "-w", "--stdin");
  const inner = await gitFeed(work.checkout, `100644 blob ${blob}\tconfig\n`, "mktree");
  const tree = await gitFeed(work.checkout, `040000 tree ${inner}\t.git\n`, "mktree");
  return gitIn(work.checkout, "commit-tree", tree, "-p", work.base, "-m", "forbidden");
}

const bad: [string, string, (work: Work) => Promise<[head: string, bytes: Uint8Array]>][] = [
  [
    "a damaged bundle",
    "damaged_bundle",
    async (work) => {
      const head = await work.commit("work");
      const bytes = await work.bundle(head);
      return [head, bytes.fill(0, bytes.length - 60)];
    },
  ],
  [
    "a bundle without one object",
    "damaged_bundle",
    async (work) => {
      const head = await work.commit("work");
      return [head, await withoutFile(work, head)];
    },
  ],
  [
    "an object that Git forbids",
    "damaged_bundle",
    async (work) => {
      const head = await withForbiddenTree(work);
      return [head, await work.bundle(head)];
    },
  ],
  [
    "an unrelated history",
    "unrelated_history",
    async (work) => {
      await gitIn(work.checkout, "switch", "--quiet", "--orphan", "lone");
      const head = await work.commit("alone");
      return [head, await work.bundle(head, null)];
    },
  ],
];
test.each(bad)("%s is refused, and neither the copy nor the folder takes it", async (...given) => {
  const [, reason, make] = given;
  const work = await started();
  const refs = await work.refs();
  const [head, bytes] = await make(work);
  const answer = await handBack(work, head, bytes).then(
    () => "taken",
    (error: unknown) => answerForFailure(error, 1),
  );
  expect(answer).toMatchObject({ state: "refused", reason });
  expect(answer).toHaveProperty("message", expect.stringMatching(/\S/));
  expect(await work.refs()).toEqual(refs);
  work.unchanged();
});

const answerTo = (taken: Promise<unknown>) =>
  taken.then(
    () => "taken",
    (error: unknown) => answerForFailure(error, 5),
  );

test("commits wait as long as it takes when Paws can't write to its copy", async () => {
  const work = await started();
  const head = await work.commit("work");
  const bytes = await work.bundle(head);
  const branchLock = join(work.copy, "refs/heads/work.lock");
  writeFileSync(branchLock, "");
  const ref = { ref: "work" };
  expect(await answerTo(handBack(work, head, bytes, ref))).toMatchObject({ counted: false });
  rmSync(branchLock);
  expect(await answerTo(handBack(work, head, bytes, ref))).toBe("taken");
  expect(await gitIn(work.copy, "rev-parse", "refs/heads/work")).toBe(head);
});

test("the second of two results for one branch learns where the first one put it", async () => {
  const work = await started();
  const first = await work.commit("first");
  const bytes = await work.bundle(first);
  const second = await work.commit("second");
  const meanwhile = () => handBack(work, first, bytes);
  const late = handBack(work, second, await work.bundle(second), { meanwhile });
  expect(await answerTo(late)).toEqual({ state: "moved", head: first });
  expect(await gitIn(work.copy, "rev-parse", `refs/heads/${BRANCH}`)).toBe(first);
});

test("a copy that Paws can't reach is no verdict about the change", async () => {
  const work = await started();
  const change = { baseSha: work.base, headSha: work.base };
  const copies = join(root, "copies");
  renameSync(copies, `${copies}-away`);
  try {
    expect(await answerTo(folders.returned.check(work.id, change))).toMatchObject({
      counted: false,
    });
  } finally {
    renameSync(`${copies}-away`, copies);
  }
  expect(await folders.returned.check(work.id, change)).toEqual({ state: "ready", ...change });
});

test("returned commits never become the owner's branch in the copy", async () => {
  const work = await started();
  const head = await work.commit("work");
  const attempt = handBack(work, head, await work.bundle(head), { ref: "main" });
  await expect(attempt).rejects.toThrow("can't replace the owner's branch");
  expect(await gitIn(work.copy, "rev-parse", "main")).toBe(work.base);
});

test("a change is refused when its commits are missing, broken or start somewhere else", async () => {
  const work = await started();
  const check = (baseSha: string, headSha: string) =>
    folders.returned.check(work.id, { baseSha, headSha });
  const nowhere = "1".repeat(40);
  expect(await check(work.base, nowhere)).toMatchObject({ reason: "damaged_bundle" });
  expect(await check(nowhere, work.base)).toMatchObject({ reason: "unrelated_history" });

  const entry = `100644 blob ${nowhere}\tgone\n`;
  const tree = await gitFeed(work.copy, entry, "mktree", "--missing");
  const broken = await gitIn(work.copy, "commit-tree", tree, "-p", work.base, "-m", "broken");
  expect(await check(work.base, broken)).toMatchObject({ reason: "damaged_bundle" });

  const whole = await gitIn(work.copy, "rev-parse", "main^{tree}");
  const alone = await gitIn(work.copy, "commit-tree", whole, "-m", "alone");
  expect(await check(work.base, alone)).toMatchObject({
    ...{ state: "refused", reason: "unrelated_history" },
    message: expect.stringContaining(work.base.slice(0, 7)),
  });
  work.unchanged();
});
