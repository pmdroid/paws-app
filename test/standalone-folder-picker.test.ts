import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openLocalWorkspace, type Db } from "../src/db";
import { createLocalRepositories } from "../src/local-repositories";
import { createFolderBrowser } from "../src/local-repositories/browse";
import { folderState, gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const actor = { workspaceId: "01JZFOLDERS00000000000000W", userId: "01JZFOLDERS00000000000000U" };

let root = "";
let store: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paws-folder-picker-")));
  ({ db: store, close } = await tempStore());
  await openLocalWorkspace(store, { ...actor, now: 1 });
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

let made = 0;
function fresh(): string {
  const path = join(root, `case-${++made}`);
  mkdirSync(path);
  return path;
}

const folders = (more: { home?: string; uid?: number } = {}) =>
  createLocalRepositories({
    store,
    root: join(root, "copies"),
    vmProviders: async () => ["host"],
    ...more,
  });

async function list(path: string | null, more: { home?: string; uid?: number } = {}) {
  const answer = await folders(more).browse(actor.workspaceId, path);
  if (!answer.ok) throw new Error(answer.message);
  return answer;
}

const refusal = async (path: string) => {
  const answer = await folders().browse(actor.workspaceId, path);
  return answer.ok ? null : answer.message;
};

test("the list starts at home and holds only folders, in the order people expect", async () => {
  const home = fresh();
  for (const name of ["shop-10", "shop-9", "Archive", ".hidden", "two\nlines"])
    mkdirSync(join(home, name));
  writeFileSync(join(home, "secret-plan.txt"), "x");
  const answer = await list(null, { home });
  expect(answer.folder.path).toBe(home);
  expect(answer.parent).toBe(dirname(home));
  expect(answer.folders.map(({ name }) => name)).toEqual(["Archive", "shop-9", "shop-10"]);
  expect(answer.more).toBe(false);
  expect((await list(null, { home: join(home, "gone") })).folder.path).toBe("/");
  expect((await list("/")).parent).toBeNull();
});

test("Git folders are marked, and one that Paws can't use says why", async () => {
  const home = fresh();
  mkdirSync(join(home, "photos"));
  const { path } = await ownersFolder(join(home, "widgets"));
  await gitIn(path, "worktree", "add", "--quiet", join(home, "worktree"));
  await gitIn(home, "init", "--quiet", "--bare", join(home, "server.git"));
  const before = folderState(home);
  const { folders: found } = await list(home);
  expect(found.map(({ name, git, refusal: why }) => [name, git, why])).toEqual([
    ["photos", false, null],
    ["server.git", true, expect.stringContaining("bare repository")],
    ["widgets", true, null],
    ["worktree", true, expect.stringContaining("in another folder")],
  ]);
  expect(folderState(home)).toEqual(before);
  const other = await list(home, { uid: 4_242_424 });
  expect(other.folders.find(({ name }) => name === "widgets")).toMatchObject({
    git: true,
    refusal: expect.stringContaining("another user"),
  });
});

test("a link stands for the folder it leads to, which can then be added", async () => {
  const home = fresh();
  const { path } = await ownersFolder(join(fresh(), "widgets"));
  symlinkSync(path, join(home, "work"));
  symlinkSync(join(home, "nowhere"), join(home, "broken"));
  symlinkSync("loop", join(home, "loop"));
  writeFileSync(join(home, "note"), "x");
  symlinkSync(join(home, "note"), join(home, "note-link"));
  const [only, ...rest] = (await list(home)).folders;
  expect(rest).toEqual([]);
  expect(only).toMatchObject({ name: "work", path, git: true, refusal: null, added: false });
  const added = await folders().register({ actor, path: only!.path, branch: null, name: null });
  expect(added.ok).toBe(true);
  expect((await list(home)).folders[0]).toMatchObject({ added: true });
  expect((await list(join(home, "work"))).folder).toMatchObject({ path, added: true });
});

test("a folder whose name ends in a space is not taken for its neighbor", async () => {
  const home = fresh();
  await ownersFolder(join(home, "shop"));
  const { path } = await ownersFolder(join(home, "shop "));
  const { folders: found } = await list(home);
  expect(found.map(({ name }) => name).sort()).toEqual(["shop", "shop "]);
  expect((await list(path)).folder.path).toBe(path);
  const added = await folders().register({ actor, path, branch: null, name: null });
  expect(added).toMatchObject({ ok: true, repository: { path } });
});

test("the list doesn't touch network disks, not even through a link", async () => {
  const home = fresh();
  for (const name of ["code", "away disk", "closer"]) mkdirSync(join(home, name));
  await ownersFolder(join(home, "away disk", "shop"));
  symlinkSync(join(home, "away disk", "shop"), join(home, "link"));
  symlinkSync("link", join(home, "link-to-link"));
  symlinkSync(home, join(home, "closer", "back"));
  symlinkSync("closer/back/away disk/shop", join(home, "link-in-the-middle"));
  symlinkSync("closer/../code", join(home, "near"));
  const mount = (path: string, kind: string) =>
    `36 35 0:42 / ${path.replaceAll(" ", "\\040")} rw,noatime shared:1 - ${kind} server:/disk rw`;
  const browse = createFolderBrowser({
    store,
    mounts: async () =>
      [
        mount("/", "fuse.overlay"),
        mount(join(home, "away disk"), "nfs4"),
        mount(join(home, "code"), "ext4"),
      ].join("\n"),
  });
  const reasons = async (path: string) => {
    const answer = await browse(actor.workspaceId, path);
    return answer.ok && answer.folders.map(({ name, git, refusal: why }) => [name, git, why]);
  };
  const elsewhere = "This is on a network or shared disk. Open it to see if it is a Git folder.";
  expect(await reasons(home)).toEqual([
    ["away disk", false, elsewhere],
    ["closer", false, null],
    ["code", false, null],
    ["near", false, null],
  ]);
  expect(await reasons(join(home, "away disk"))).toEqual([["shop", true, null]]);
  const path = join(home, "away disk", "shop");
  expect((await folders().register({ actor, path, branch: null, name: "away" })).ok).toBe(true);
  const automounter = createFolderBrowser({
    store,
    mounts: async () => mount(join(home, "away disk"), "autofs"),
  });
  expect(await automounter(actor.workspaceId, join(home, "away disk"))).toMatchObject({
    folders: [{ name: "shop", git: true, refusal: null, added: true }],
  });
  expect(await automounter(actor.workspaceId, home)).toMatchObject({
    folders: [{ refusal: elsewhere }, { name: "closer" }, { name: "code" }, { name: "near" }],
  });
});

test("a folder that doesn't answer gets a reason and is asked only once at a time", async () => {
  const home = fresh();
  let asked = 0;
  const reached = Promise.withResolvers<void>();
  const away = Promise.withResolvers<string>();
  const browse = createFolderBrowser({
    store,
    patienceMs: 300,
    mounts: () => {
      asked++;
      reached.resolve();
      return away.promise;
    },
  });
  const silent = {
    ok: false,
    message: "This folder doesn't answer. It may be on a network disk that is away.",
  } as const;
  expect(await browse(actor.workspaceId, home)).toEqual(silent);
  expect(await browse(actor.workspaceId, home)).toEqual(silent);
  await reached.promise;
  expect(asked).toBe(1);
  away.resolve("");
  await waitFor(async () => (await browse(actor.workspaceId, home)).ok);
});

test("a list of very many folders says that there are more", async () => {
  const home = fresh();
  for (let at = 0; at < 501; at++) mkdirSync(join(home, `folder-${at}`));
  const answer = await list(home);
  expect(answer.folders).toHaveLength(500);
  expect(answer.more).toBe(true);
});

test("a path that leads to no folder gets a reason that doesn't repeat it", async () => {
  const home = fresh();
  writeFileSync(join(home, "note"), "x");
  expect(await refusal(join(home, "absent"))).toBe("Paws found no folder there.");
  expect(await refusal(join(home, "note"))).toBe("Paws found no folder there.");
  expect(await refusal(join(home, "x".repeat(300)))).toBe("Paws found no folder there.");
  for (const path of ["", "code", "~/code", `${home}\u0000`])
    expect(await refusal(path)).toBe("Give the folder's full path, starting with /.");
});

// Why: No permission stops the root user.
test.skipIf(process.getuid?.() === 0)("a closed folder is shown and can't be opened", async () => {
  const home = fresh();
  const closed = join(home, "closed");
  mkdirSync(closed);
  chmodSync(closed, 0o000);
  try {
    expect((await list(home)).folders[0]).toMatchObject({
      open: false,
      git: false,
      refusal: "Paws isn't allowed to open this folder.",
    });
    expect(await refusal(closed)).toBe("Paws isn't allowed to open this folder.");
  } finally {
    chmodSync(closed, 0o700);
  }
});

test("a Paws with sign-in lists nothing", async () => {
  const connected = await tempStore();
  try {
    const answer = await createLocalRepositories({
      store: connected.db,
      root: join(root, "copies"),
      vmProviders: async () => ["host"],
    }).browse(actor.workspaceId, root);
    expect(answer).toEqual({ ok: false, message: expect.stringContaining("without sign-in") });
  } finally {
    await connected.close();
  }
});
