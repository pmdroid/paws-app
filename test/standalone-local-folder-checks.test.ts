import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openLocalWorkspace, type Db } from "../src/db";
import { createLocalRepositories, FOLDER_REFUSALS } from "../src/local-repositories";
import { folderState, gitFeed, gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";

const actor = { workspaceId: "01JZFOLDERS00000000000000W", userId: "01JZFOLDERS00000000000000U" };

let root = "";
let store: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paws-folder-checks-")));
  ({ db: store, close } = await tempStore());
  await openLocalWorkspace(store, { ...actor, now: 1 });
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

let made = 0;
const fresh = () => join(root, `case-${++made}`);
const folders = (uid?: number) =>
  createLocalRepositories({
    store,
    root: join(root, "copies"),
    vmProviders: async () => ["host", "boat"],
    ...(uid === undefined ? {} : { uid }),
  });
const ask = (path: string, more: { branch?: string; uid?: number } = {}) =>
  folders(more.uid).register({ actor, path, branch: more.branch ?? null, name: null });
const copies = () => (existsSync(join(root, "copies")) ? readdirSync(join(root, "copies")) : []);

type Reason = (typeof FOLDER_REFUSALS)[number];
type Case = {
  reason: Reason;
  what: string;
  // Why: Returns the folder to register, when it isn't the one that was made.
  cause: (path: string) => Promise<string | void> | string | void;
  fix: (path: string) => Promise<string | void> | string | void;
  branch?: string;
};

const setting = (what: string, reason: Reason, key: string, value: string): Case => ({
  what,
  reason,
  cause: async (path) => void (await gitIn(path, "config", "--file=.git/config", key, value)),
  fix: async (path) => void (await gitIn(path, "config", "--file=.git/config", "--unset", key)),
});
const file = (what: string, reason: Reason, name: string, text: string): Case => ({
  what,
  reason,
  cause: (path) => {
    mkdirSync(join(path, name, ".."), { recursive: true });
    writeFileSync(join(path, name), text);
  },
  fix: (path) => rmSync(join(path, name)),
});
const committed = (what: string, reason: Reason, cause: (path: string) => Promise<void>): Case => ({
  what,
  reason,
  cause: async (path) => {
    await cause(path);
    await gitIn(path, "commit", "--quiet", "--message=Cause");
  },
  fix: async (path) => void (await gitIn(path, "reset", "--quiet", "--soft", "HEAD~1")),
});
const linked = (what: string, name: string): Case => ({
  what,
  reason: "git_is_a_link",
  cause: (path) => {
    renameSync(join(path, name), `${path}-moved`);
    symlinkSync(`${path}-moved`, join(path, name));
  },
  fix: (path) => {
    rmSync(join(path, name));
    renameSync(`${path}-moved`, join(path, name));
  },
});

const pipe = (what: string, find: (path: string) => string | Promise<string>): Case => ({
  what,
  reason: "not_a_repository",
  cause: async (path) => {
    const object = join(path, ".git", await find(path));
    renameSync(object, join(path, "pipe-away"));
    await Bun.spawn(["mkfifo", object]).exited;
  },
  fix: async (path) => {
    const object = join(path, ".git", await find(path));
    rmSync(object);
    renameSync(join(path, "pipe-away"), object);
  },
});
const headObject = async (path: string) => {
  const head = readFileSync(join(path, ".git/refs/heads/master"), "utf8").trim();
  return `objects/${head.slice(0, 2)}/${head.slice(2)}`;
};
const rawCommit = async (path: string, text: string) => {
  const kind = ["hash-object", "-t", "commit", "-w", "--literally", "--stdin"];
  return await gitFeed(path, text, ...kind);
};

const APP_BLOB = "b8/0f0bd60822d4fa4893de455958ef32f6c521bf";

const cases: Case[] = [
  {
    what: "a folder without Git",
    reason: "not_a_repository",
    cause: (path) => renameSync(join(path, ".git"), join(path, "git-away")),
    fix: (path) => renameSync(join(path, "git-away"), join(path, ".git")),
  },
  {
    what: "a folder that isn't there",
    reason: "not_a_repository",
    cause: (path) => renameSync(path, `${path}-away`),
    fix: (path) => renameSync(`${path}-away`, path),
  },
  {
    what: "a folder inside the repository",
    reason: "not_a_repository",
    cause: (path) => join(path, "src"),
    fix: (path) => path,
  },
  {
    what: "a bare repository",
    reason: "bare",
    cause: async (path) => {
      await gitIn(path, "clone", "--quiet", "--bare", path, `${path}.git`);
      return `${path}.git`;
    },
    fix: async (path) => {
      await gitIn(path, "clone", "--quiet", `${path}.git`, `${path}-clone`);
      return `${path}-clone`;
    },
  },
  setting("a repository that says it is bare", "bare", "core.bare", "true"),
  {
    what: "a linked worktree",
    reason: "linked_worktree",
    cause: async (path) => {
      await gitIn(path, "worktree", "add", "--quiet", "-b", "side", `${path}-side`);
      return `${path}-side`;
    },
    fix: (path) => path,
  },
  setting("a worktree in another place", "linked_worktree", "core.worktree", "/tmp"),
  file("Git data in another folder", "linked_worktree", ".git/commondir", "../other\n"),
  {
    what: "a link to the folder",
    reason: "git_is_a_link",
    cause: (path) => {
      symlinkSync(path, `${path}-link`);
      return `${path}-link`;
    },
    fix: (path) => path,
  },
  linked(".git that is a link", ".git"),
  linked("objects that are a link", ".git/objects"),
  linked("settings that are a link", ".git/config"),
  linked("branches that are a link", ".git/refs/heads"),
  linked("one branch that is a link", ".git/refs/heads/master"),
  {
    what: "commits that are links into another repository",
    reason: "git_is_a_link",
    cause: async (path) => {
      const other = await ownersFolder(`${path}-private`);
      const object = await headObject(path);
      renameSync(join(path, ".git", dirname(object)), `${path}-moved`);
      symlinkSync(join(other.path, ".git/objects"), join(path, ".git", dirname(object)));
    },
    fix: async (path) => {
      const object = await headObject(path);
      rmSync(join(path, ".git", dirname(object)));
      renameSync(`${path}-moved`, join(path, ".git", dirname(object)));
    },
  },
  {
    what: "a pack that is a link",
    reason: "git_is_a_link",
    cause: async (path) => {
      await gitIn(path, "repack", "--quiet", "-a", "-d");
      const [pack] = readdirSync(join(path, ".git/objects/pack")).filter((name) =>
        name.endsWith(".pack"),
      );
      renameSync(join(path, ".git/objects/pack", pack!), `${path}.pack`);
      symlinkSync(`${path}.pack`, join(path, ".git/objects/pack", pack!));
    },
    fix: (path) => {
      const packs = join(path, ".git/objects/pack");
      const pack = join(
        packs,
        readdirSync(packs).find((name) => name.endsWith(".pack"))!,
      );
      rmSync(pack);
      renameSync(`${path}.pack`, pack);
    },
  },
  pipe("a commit that is a pipe", headObject),
  pipe("a branch that is a pipe", () => "refs/heads/master"),
  {
    what: "a branch name that only a tag has",
    reason: "no_branch",
    branch: "ghost",
    cause: async (path) =>
      void (await gitIn(path, "update-ref", "refs/tags/refs/heads/ghost", "HEAD")),
    fix: async (path) => {
      await gitIn(path, "update-ref", "-d", "refs/tags/refs/heads/ghost");
      await gitIn(path, "branch", "ghost");
    },
  },
  {
    what: "a branch that stands for the stash",
    reason: "no_branch",
    branch: "alias",
    cause: async (path) => {
      await gitIn(path, "update-ref", "refs/stash", "HEAD");
      await gitIn(path, "symbolic-ref", "refs/heads/alias", "refs/stash");
    },
    fix: async (path) =>
      void (await gitIn(path, "symbolic-ref", "refs/heads/alias", "refs/heads/master")),
  },
  {
    what: "a branch that isn't there",
    reason: "no_branch",
    branch: "release",
    cause: () => {},
    fix: async (path) => void (await gitIn(path, "branch", "release")),
  },
  {
    what: "a checked out commit without a branch",
    reason: "no_branch",
    cause: async (path) => void (await gitIn(path, "checkout", "--quiet", "--detach")),
    fix: async (path) => void (await gitIn(path, "checkout", "--quiet", "master")),
  },
  {
    what: "a shallow clone",
    reason: "shallow_or_partial",
    cause: async (path) => {
      await gitIn(path, "commit", "--quiet", "--allow-empty", "--message=Second");
      await gitIn(path, "clone", "--quiet", "--depth=1", `file://${path}`, `${path}-shallow`);
      return `${path}-shallow`;
    },
    fix: async (path) => {
      await gitIn(`${path}-shallow`, "fetch", "--quiet", "--unshallow");
      return `${path}-shallow`;
    },
  },
  setting("a partial clone", "shallow_or_partial", "remote.origin.promisor", "true"),
  setting("a clone with a filter", "shallow_or_partial", "remote.o.partialclonefilter", "tree:0"),
  file("a pack from a partial clone", "shallow_or_partial", ".git/objects/pack/p.promisor", ""),
  {
    what: "borrowed commits",
    reason: "borrowed_objects",
    cause: async (path) => {
      await gitIn(path, "clone", "--quiet", "--shared", path, `${path}-shared`);
      return `${path}-shared`;
    },
    fix: async (path) => {
      await gitIn(`${path}-shared`, "repack", "--quiet", "-a", "-d");
      rmSync(join(`${path}-shared`, ".git/objects/info/alternates"));
      return `${path}-shared`;
    },
  },
  setting("a format from the future", "unsupported_format", "core.repositoryformatversion", "7"),
  setting("an unknown extension", "unsupported_format", "extensions.surprise", "true"),
  {
    what: "another kind of commit ID",
    reason: "unsupported_format",
    cause: async (path) => {
      await gitIn(path, "init", "--quiet", "--object-format=sha256", `${path}-sha256`);
      await gitIn(`${path}-sha256`, "commit", "--quiet", "--allow-empty", "--message=First");
      return `${path}-sha256`;
    },
    fix: (path) => path,
  },
  {
    what: "settings that Git can't read",
    reason: "unsupported_format",
    cause: async (path) => {
      renameSync(join(path, ".git/config"), `${path}-config`);
      writeFileSync(join(path, ".git/config"), "[broken\n");
    },
    fix: (path) => renameSync(`${path}-config`, join(path, ".git/config")),
  },
  {
    what: "a replaced commit",
    reason: "replaced_objects",
    cause: async (path) => {
      await gitIn(path, "commit", "--quiet", "--allow-empty", "--message=Second");
      await gitIn(path, "replace", "HEAD", "HEAD~1");
    },
    fix: async (path) => {
      await gitIn(path, "replace", "--delete", "HEAD");
      rmSync(join(path, ".git/refs/replace"), { recursive: true, force: true });
    },
  },
  {
    what: "a replaced commit in packed branches",
    reason: "replaced_objects",
    cause: async (path) => {
      await gitIn(path, "commit", "--quiet", "--allow-empty", "--message=Second");
      await gitIn(path, "replace", "HEAD", "HEAD~1");
      await gitIn(path, "pack-refs", "--all");
      rmSync(join(path, ".git/refs/replace"), { recursive: true, force: true });
    },
    fix: async (path) => {
      await gitIn(path, "replace", "--delete", "HEAD");
      rmSync(join(path, ".git/refs/replace"), { recursive: true, force: true });
    },
  },
  file("grafted commits", "replaced_objects", ".git/info/grafts", `${"a".repeat(40)}\n`),
  setting("settings from another file", "unsafe_config", "include.path", "../more"),
  setting(
    "settings from another file on a condition",
    "unsafe_config",
    "includeIf.onbranch:master.path",
    "../more",
  ),
  setting("a hook in the settings", "unsafe_config", "hook.lint.command", "true"),
  {
    what: "a hook in the settings of the worktree",
    reason: "unsafe_config",
    cause: async (path) => {
      await gitIn(path, "config", "extensions.worktreeConfig", "true");
      await gitIn(path, "config", "--worktree", "hook.lint.event", "pre-commit");
    },
    fix: (path) => rmSync(join(path, ".git/config.worktree")),
  },
  committed("a submodule", "submodules", async (path) => {
    const head = await gitIn(path, "rev-parse", "HEAD");
    await gitIn(path, "update-index", "--add", "--cacheinfo", `160000,${head},library`);
  }),
  committed("a list of submodules", "submodules", async (path) => {
    writeFileSync(join(path, ".gitmodules"), '[submodule "library"]\n\tpath = library\n');
    await gitIn(path, "add", ".gitmodules");
  }),
  committed("files in Git LFS", "large_file_storage", async (path) => {
    writeFileSync(join(path, "src/.gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
    await gitIn(path, "add", "src/.gitattributes");
  }),
  file(
    "Git LFS set up in this folder only",
    "large_file_storage",
    ".git/info/attributes",
    "*.bin filter=lfs\n",
  ),
  {
    what: "a commit that Git finds damaged",
    reason: "damaged",
    cause: async (path) => {
      const tree = await gitIn(path, "rev-parse", "HEAD^{tree}");
      const parent = await gitIn(path, "rev-parse", "HEAD");
      const bad = await rawCommit(path, `tree ${tree}\nparent ${parent}\n\nNo author\n`);
      writeFileSync(join(path, ".git/refs/heads/master"), `${bad}\n`);
      writeFileSync(`${path}-good`, parent);
    },
    fix: (path) =>
      writeFileSync(
        join(path, ".git/refs/heads/master"),
        readFileSync(`${path}-good`, "utf8") + "\n",
      ),
  },
  {
    what: "a file that is missing",
    reason: "damaged",
    cause: (path) => {
      renameSync(join(path, ".git/objects", APP_BLOB), `${path}-blob`);
    },
    fix: (path) => void renameSync(`${path}-blob`, join(path, ".git/objects", APP_BLOB)),
  },
  {
    what: "more branches than Paws reads",
    reason: "too_large",
    cause: (path) => {
      writeFileSync(join(path, ".git/packed-refs"), "");
      truncateSync(join(path, ".git/packed-refs"), 65 * 1024 * 1024);
    },
    fix: (path) => rmSync(join(path, ".git/packed-refs")),
  },
  {
    what: "a small branch that lists hundreds of millions of files",
    reason: "too_large",
    cause: async (path) => {
      let tree = await gitIn(path, "rev-parse", "HEAD:src");
      for (let level = 0; level < 4; level += 1) {
        const lines = Array.from({ length: 150 }, (_, at) => `040000 tree ${tree}\td${at}`);
        tree = await gitFeed(path, `${lines.join("\n")}\n`, "mktree");
      }
      writeFileSync(`${path}-good`, await gitIn(path, "rev-parse", "HEAD"));
      const bomb = await gitIn(path, "commit-tree", tree, "-m", "Many");
      await gitIn(path, "update-ref", "refs/heads/master", bomb);
    },
    fix: async (path) =>
      void (await gitIn(
        path,
        "update-ref",
        "refs/heads/master",
        readFileSync(`${path}-good`, "utf8"),
      )),
  },
];

test("every reason to refuse a folder has a case here", () => {
  expect(new Set([...cases.map((one) => one.reason), "other_owner"])).toEqual(
    new Set(FOLDER_REFUSALS),
  );
});

test.each(cases)("$what is refused, and works once that is gone", async (one) => {
  const { path } = await ownersFolder(fresh());
  const more = one.branch ? { branch: one.branch } : {};
  const before = copies();
  const asked = (await one.cause(path)) ?? path;
  const state = existsSync(asked) ? folderState(asked) : null;
  const refusal = await ask(asked, more);
  expect(refusal).toMatchObject({ ok: false, reason: one.reason });
  if (refusal.ok) throw new Error("not refused");
  expect(refusal.message).toMatch(/^[A-Z].*\.$/);
  expect(refusal.message).not.toContain(root);
  if (state) expect(folderState(asked)).toEqual(state);
  expect(copies()).toEqual(before);

  const fixed = (await one.fix(path)) ?? path;
  expect(await ask(fixed, more)).toMatchObject({ ok: true });
});

test("a folder of another user is refused, and works for its own user", async () => {
  const { path } = await ownersFolder(fresh());
  const uid = process.getuid!();
  expect(await ask(path, { uid: uid + 1 })).toMatchObject({ ok: false, reason: "other_owner" });
  expect(await ask(path, { uid })).toMatchObject({ ok: true });
});

test("no program that the folder names ever runs", async () => {
  const { path } = await ownersFolder(fresh(), {
    ".gitattributes": "* filter=marker diff=marker merge=marker\n",
  });
  const ran = join(root, "ran");
  mkdirSync(ran);
  const marker = (name: string) => {
    const program = join(root, `marker-${name}`);
    writeFileSync(program, `#!/bin/sh\n: > "${join(ran, name)}"\ncat 2>/dev/null\n`);
    chmodSync(program, 0o755);
    return program;
  };
  // Why: Proves that the marker works, because the rest of the test looks for files that are absent.
  await Bun.spawn([marker("control")], { stdin: "ignore", stdout: "ignore" }).exited;
  expect(readdirSync(ran)).toEqual(["control"]);
  rmSync(join(ran, "control"));

  const hooks = join(path, ".git/hooks");
  const configured = join(root, "configured-hooks");
  mkdirSync(hooks, { recursive: true });
  mkdirSync(configured);
  for (const hook of [
    "post-index-change",
    "reference-transaction",
    "pre-auto-gc",
    "post-checkout",
    "pre-push",
    "fsmonitor-watchman",
  ]) {
    renameSync(marker(`hook-${hook}`), join(hooks, hook));
    renameSync(marker(`configured-${hook}`), join(configured, hook));
  }
  const settings: [string, string][] = [
    ["core.hooksPath", configured],
    ["core.fsmonitor", marker("fsmonitor")],
    ["core.sshCommand", marker("ssh")],
    ["core.gitProxy", marker("git-proxy")],
    ["core.askPass", marker("ask-pass")],
    ["core.pager", marker("pager")],
    ["core.editor", marker("editor")],
    ["core.alternateRefsCommand", marker("alternate-refs")],
    ["credential.helper", marker("credential")],
    ["uploadpack.packObjectsHook", marker("pack-objects")],
    ["protocol.allow", "always"],
    ["protocol.ext.allow", "always"],
    ["remote.origin.url", `ext::${marker("remote")}`],
    ["remote.origin.uploadpack", marker("remote-uploadpack")],
    ["gc.auto", "1"],
    ["gc.recentObjectsHook", marker("recent-objects")],
    ["filter.marker.clean", marker("clean")],
    ["filter.marker.smudge", marker("smudge")],
    ["filter.marker.process", marker("process")],
    ["filter.marker.required", "true"],
    ["diff.marker.textconv", marker("textconv")],
    ["diff.marker.command", marker("diff")],
    ["diff.external", marker("external-diff")],
    ["merge.marker.driver", marker("merge")],
    ["gpg.program", marker("gpg")],
    ["commit.gpgSign", "true"],
    ["log.showSignature", "true"],
    ["alias.rev-parse", `!${marker("alias")}`],
    ["alias.bundle", `!${marker("alias-bundle")}`],
    ["trace2.eventTarget", join(ran, "trace")],
    ["transfer.fsckObjects", "false"],
  ];
  const text = settings.map(([key, value]) => {
    const at = key.lastIndexOf(".");
    const [section, ...rest] = key.slice(0, at).split(".");
    return `[${section}${rest.length ? ` "${rest.join(".")}"` : ""}]\n\t${key.slice(at + 1)} = ${value}\n`;
  });
  appendFileSync(join(path, ".git/config"), text.join(""));
  // Why: Git reads a file for sure, and so runs its filter, when its time isn't the one that Git keeps.
  utimesSync(join(path, "staged.txt"), 1, 1);

  const state = folderState(path);
  const local = folders();
  const registered = await local.register({ actor, path, branch: null, name: "Markers" });
  if (!registered.ok) throw new Error(registered.message);
  expect(await local.refresh(registered.repository.id)).toMatchObject({ usable: true });
  expect(folderState(path)).toEqual(state);
  expect(readdirSync(ran)).toEqual([]);

  // Why: The same markers do run when Git is used the usual way, so their silence above says something.
  await gitIn(path, "status").catch(() => "");
  const second = await gitIn(path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Second");
  await gitIn(path, "update-ref", "refs/heads/master", second);
  expect(readdirSync(ran)).toEqual(
    expect.arrayContaining(["configured-reference-transaction", "fsmonitor", "process"]),
  );
  for (const name of readdirSync(ran)) rmSync(join(ran, name));
  const next = folderState(path);
  expect(await local.refresh(registered.repository.id)).toMatchObject({
    usable: true,
    head: second,
  });
  expect(await local.remove(actor, registered.repository.id)).toBe(true);
  expect(readdirSync(ran)).toEqual([]);
  expect(folderState(path)).toEqual(next);
});

async function kept(path: string, branch: string | null = null) {
  const local = folders();
  const result = await local.register({ actor, path, branch, name: path });
  if (!result.ok) throw new Error(result.message);
  const { id } = result.repository;
  const copy = join(root, "copies", `${id.slice("local:".length)}.git`);
  return { local, id, copy, has: (name: string) => inCopy(copy, name) };
}
const inCopy = (copy: string, name: string) =>
  gitIn(copy, "cat-file", "-e", name).then(
    () => true,
    () => false,
  );

test("only the commits of the chosen branch arrive", async () => {
  const { path, head } = await ownersFolder(fresh());
  const side = await gitIn(path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "Side");
  await gitIn(path, "update-ref", "refs/heads/side", side);
  await gitIn(path, "tag", "-a", "v1", "-m", "Tag", "HEAD");
  const tag = await gitIn(path, "rev-parse", "v1");
  await gitIn(path, "notes", "add", "-m", "Note", "HEAD");
  const note = await gitIn(path, "rev-parse", "refs/notes/commits");
  await gitIn(path, "stash", "--quiet");
  const stash = await gitIn(path, "rev-parse", "refs/stash");
  const { copy, has } = await kept(path);
  expect(await has(head)).toBe(true);
  for (const other of [side, tag, note, stash]) expect(await has(other)).toBe(false);
  expect(await gitIn(copy, "for-each-ref", "--format=%(refname)")).toBe(
    `refs/heads/main\nrefs/paws/copied/${head}`,
  );
});

test("a commit that Paws refuses never reaches the copy, also when Paws looks again", async () => {
  const { path, head } = await ownersFolder(fresh());
  const { local, id, copy, has } = await kept(path);
  await gitIn(path, "update-index", "--add", "--cacheinfo", `160000,${head},library`);
  await gitIn(path, "commit", "--quiet", "--message=Submodule");
  const bad = await gitIn(path, "rev-parse", "HEAD");
  for (let look = 0; look < 2; look += 1) {
    expect(await local.refresh(id)).toMatchObject({ usable: false, reason: "submodules" });
    expect(await has(bad)).toBe(false);
  }
  expect(await gitIn(copy, "rev-parse", "main")).toBe(head);
});

test("a branch name that ends in another kind of space is not the branch without it", async () => {
  const { path } = await ownersFolder(fresh());
  const other = await gitIn(path, "commit-tree", "HEAD^{tree}", "-m", "Other");
  await gitIn(path, "update-ref", "refs/heads/master\u00a0", other);
  const { copy } = await kept(path, "master\u00a0");
  expect(await gitIn(copy, "rev-parse", "main")).toBe(other);
});

test("the server's own Git settings and a device as an attributes file change nothing", async () => {
  const { path, head } = await ownersFolder(fresh());
  appendFileSync(join(path, ".git/config"), "[core]\n\tattributesFile = /dev/zero\n");
  const hostile = {
    GIT_DIR: "/nonexistent",
    GIT_OBJECT_DIRECTORY: "/nonexistent",
    GIT_CONFIG_PARAMETERS: "'core.bare=true'",
    GIT_NAMESPACE: "other",
  };
  Object.assign(process.env, hostile);
  try {
    expect(await (await kept(path)).has(head)).toBe(true);
  } finally {
    for (const name of Object.keys(hostile)) delete process.env[name];
  }
});

test("a caller that stops waiting is let go, and the next one is served", async () => {
  const { path } = await ownersFolder(fresh());
  const { local, id } = await kept(path);
  const first = local.refresh(id);
  const reason = new Error("stopped");
  expect(await local.refresh(id, AbortSignal.abort(reason)).catch((error) => error)).toBe(reason);
  expect(await first).toMatchObject({ usable: true });
  expect(await local.refresh(id)).toMatchObject({ usable: true });
});

test("a path that the database can't hold is refused", async () => {
  expect(await ask(`/${"long/".repeat(500)}`)).toMatchObject({ ok: false, reason: "invalid" });
});

test("inspecting commits neither registers the folder nor accepts a stale head", async () => {
  const { path, head } = await ownersFolder(fresh());
  const service = folders();
  const before = await service.list(actor.workspaceId);
  const result = await service.inspect({ workspaceId: actor.workspaceId, path, branch: null });
  expect(result).toMatchObject({ ok: true, head, config: "missing", checks: "missing" });
  expect(await service.list(actor.workspaceId)).toEqual(before);
  expect(JSON.stringify(result)).not.toContain(path);
  expect(
    await service.register({ actor, path, branch: null, name: null, expectedHead: "0".repeat(40) }),
  ).toMatchObject({ ok: false, reason: "invalid" });
  expect(await service.list(actor.workspaceId)).toEqual(before);
});

test("the policy patch validates both files and is pinned to the inspected commit", async () => {
  const { path, head } = await ownersFolder(fresh());
  const service = folders();
  const before = await gitIn(path, "status", "--porcelain");
  const proposal = {
    head,
    implementer: { agent: "writer", model: null },
    reviewer: { agent: "reader", model: null },
    command: ["bun", "test"],
  };
  const result = await service.inspect({
    workspaceId: actor.workspaceId,
    path,
    branch: null,
    proposal,
  });
  if (!result.ok) throw new Error(result.message);
  expect(result.patch).toContain("+++ b/.agents/paws.yaml");
  expect(result.patch).toContain("+vm:\n+  providers: [host, boat]\n");
  expect(result.patch).toContain("+++ b/.agents/closeout.yaml");
  expect(result.patch).toContain('exec: ["bun","test"]');
  expect(
    await service.inspect({
      workspaceId: actor.workspaceId,
      path,
      branch: null,
      proposal: { ...proposal, head: "0".repeat(40) },
    }),
  ).toMatchObject({ ok: false });
  expect(
    await service.inspect({
      workspaceId: actor.workspaceId,
      path,
      branch: null,
      proposal: { ...proposal, reviewer: proposal.implementer },
    }),
  ).toMatchObject({ ok: false });
  expect(await gitIn(path, "status", "--porcelain")).toBe(before);
});

test("a policy proposal preserves committed roles and only adds a missing checks file", async () => {
  const { path, head } = await ownersFolder(fresh(), {
    ".agents/paws.yaml":
      "version: 1\nagents:\n  implementer:\n    agent: writer\n    model: example\n    provider: cloud\n",
  });
  const result = await folders().inspect({
    workspaceId: actor.workspaceId,
    path,
    branch: null,
    proposal: { head, command: ["bun", "test"] },
  });
  if (!result.ok || !result.patch) throw new Error("missing patch");
  expect(result.roles).toEqual([
    { role: "implementer", agent: "writer", model: "example", provider: "cloud" },
  ]);
  expect(result.patch).not.toContain("paws.yaml");
  expect(result.patch).toContain("+++ b/.agents/closeout.yaml");
  expect(await gitFeed(path, result.patch, "apply", "--check", "-")).toBe("");
});

test("explicit approval adds one setup branch and preserves the checkout and dirty files", async () => {
  const { path, head } = await ownersFolder(fresh());
  const service = folders();
  const proposal = {
    head,
    implementer: { agent: "writer", model: null },
    reviewer: { agent: "reader", model: null },
    command: ["bun", "test"],
  };
  const input = { workspaceId: actor.workspaceId, path, branch: null, proposal };
  const preview = await service.inspect(input);
  if (!preview.ok || !preview.approval) throw new Error("missing approval key");
  await Bun.write(path + "/dirty", "keep");
  const before = await gitIn(path, "status", "--porcelain");
  expect(await service.inspect({ ...input, approval: "a".repeat(64) })).toMatchObject({
    ok: false,
  });
  const request = { ...input, approval: preview.approval };
  const expected = "paws-setup-" + preview.approval.slice(0, 16);
  for (let retry = 0; retry < 2; retry++) {
    expect(await service.inspect(request)).toMatchObject({ ok: true, setupBranch: expected });
  }
  expect(await gitIn(path, "show", expected + ":.agents/paws.yaml")).toContain("writer");
  expect(await gitIn(path, "show", expected + ":.agents/closeout.yaml")).toContain("bun");
  expect((await gitIn(path, "rev-parse", "HEAD")).trim()).toBe(head);
  expect(await gitIn(path, "status", "--porcelain")).toBe(before);
});

test("an invalid committed policy is never replaced or approved", async () => {
  const { path, head } = await ownersFolder(fresh(), { ".agents/paws.yaml": "agents: [" });
  const preview = await folders().inspect({
    workspaceId: actor.workspaceId,
    path,
    branch: null,
    proposal: { head, command: ["bun", "test"] },
  });
  if (!preview.ok) throw new Error(preview.message);
  expect(preview.config).toBe("invalid");
  expect(preview.patch).not.toContain("paws.yaml");
  expect(preview.approval).toBeUndefined();
});
