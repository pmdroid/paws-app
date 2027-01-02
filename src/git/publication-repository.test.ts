import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { defaultGitExec, gitEnv } from "./git";
import { setJournalSink } from "../journal";
import {
  isPublicationStagingFailure,
  publicationExec,
  PublicationStagingError,
} from "./publication";
import { GitCommandError, type GitExec } from "./types";

const exec = promisify(execFile);
const roots: string[] = [];
const token = "synthetic-acme-publication-canary";
const WIDGETS = "https://github.com/acme/widgets.git";
const GADGETS = "https://github.com/acme/gadgets.git";
const PREFIX = ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper="];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "paws-publication-repository-"));
  roots.push(root);
  const store = path.join(root, "publication");
  const worktree = path.join(root, "candidate");
  const remotes: Record<string, string> = {
    [WIDGETS]: path.join(root, "widgets.git"),
    [GADGETS]: path.join(root, "gadgets.git"),
  };
  for (const remote of Object.values(remotes))
    await exec("git", ["init", "--bare", "--initial-branch=main", remote]);
  await exec("git", ["init", "--initial-branch=main", worktree]);
  const git = async (...args: string[]) =>
    (await exec("git", args, { cwd: worktree })).stdout.trim();
  const commit = async (text: string) => {
    await writeFile(path.join(worktree, "file"), `${text}\n`);
    await git("add", ".");
    await git("commit", "-m", text);
    return git("rev-parse", "HEAD");
  };
  await commit("base");
  await git("push", remotes[WIDGETS]!, "main");
  await git("push", remotes[GADGETS]!, "main");
  const calls: { args: string[]; cwd: string; credentialed: boolean }[] = [];
  const real = defaultGitExec();
  const fake: GitExec = async (args, options) => {
    const credentialed = options.env.PAWS_GITHUB_TOKEN !== undefined;
    calls.push({ args, cwd: options.cwd, credentialed });
    if (credentialed) {
      const gitDir = args[args.indexOf("--git-dir") + 1];
      expect(args).toContain("--git-dir");
      expect(gitDir).not.toBe(worktree);
      expect(gitDir).not.toBe(path.join(worktree, ".git"));
      expect(options.cwd).not.toBe(worktree);
    } else expect(JSON.stringify(options.env)).not.toContain(token);
    const local = args.map((arg) => remotes[arg] ?? arg);
    return real(local, options);
  };
  const publication = publicationExec(fake, undefined, store);
  const push = (branch: string, remote = WIDGETS, force = false) =>
    publication(
      [...PREFIX, "push", ...(force ? ["--force"] : []), remote, `HEAD:refs/heads/${branch}`],
      {
        cwd: worktree,
        env: gitEnv(token),
      },
    );
  const fetchMain = (remote = WIDGETS) =>
    publication([...PREFIX, "fetch", remote, "+refs/heads/main:refs/paws/upstream-main"], {
      cwd: worktree,
      env: gitEnv(token),
    });
  const persistent = path.join(store, "acme", "widgets.git");
  return {
    root,
    store,
    worktree,
    remotes,
    git,
    commit,
    calls,
    fake,
    publication,
    push,
    fetchMain,
    persistent,
  };
}

function bundleCreates(calls: { args: string[] }[]) {
  return calls.filter((call) => call.args[0] === "bundle" && call.args[1] === "create");
}

async function tokenAppearsUnder(dir: string): Promise<boolean> {
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if ((await readFile(file)).includes(token)) return true;
  }
  return false;
}

test("a second push bundles only the commit the publication repository lacks", async () => {
  const f = await fixture();
  const first = await f.commit("first");
  await f.push("paws/acme-1");
  expect(bundleCreates(f.calls)[0]!.args.filter((arg) => arg.startsWith("^"))).toEqual([]);
  expect((await stat(f.persistent)).mode & 0o777).toBe(0o700);
  f.calls.length = 0;
  const second = await f.commit("second");
  await f.push("paws/acme-1");
  const [created] = bundleCreates(f.calls);
  expect(created!.args).toContain(`^${first}`);
  const bundle = created!.args[2]!;
  expect(f.calls.some((call) => call.args.includes("unbundle"))).toBe(false);
  expect(f.calls.map((call) => call.args.join(" "))).toContain(
    `--git-dir ${f.persistent} -c gc.autoDetach=false gc --auto --quiet`,
  );
  expect(bundle.startsWith(f.persistent)).toBe(false);
  const remote = f.remotes[WIDGETS]!;
  expect(
    (await exec("git", ["--git-dir", remote, "rev-parse", "refs/heads/paws/acme-1"])).stdout.trim(),
  ).toBe(second);
  expect(await tokenAppearsUnder(f.store)).toBe(false);
});

test("a push with nothing new stages no bundle and still pushes HEAD", async () => {
  const f = await fixture();
  const head = await f.commit("first");
  await f.push("paws/acme-1");
  await f.push("paws/acme-2");
  const remote = f.remotes[WIDGETS]!;
  expect(
    (await exec("git", ["--git-dir", remote, "rev-parse", "refs/heads/paws/acme-2"])).stdout.trim(),
  ).toBe(head);
});

test("a fetch runs in the publication repository and reuses the objects it has", async () => {
  const f = await fixture();
  const base = await f.git("rev-parse", "HEAD");
  await f.fetchMain();
  expect(await f.git("rev-parse", "refs/paws/upstream-main")).toBe(base);
  const upstream = path.join(f.root, "upstream");
  await exec("git", ["clone", f.remotes[WIDGETS]!, upstream]);
  await writeFile(path.join(upstream, "other"), "advance\n");
  await exec("git", ["add", "."], { cwd: upstream });
  await exec("git", ["commit", "-m", "advance main"], { cwd: upstream });
  await exec("git", ["push", "origin", "main"], { cwd: upstream });
  const advanced = (await exec("git", ["rev-parse", "HEAD"], { cwd: upstream })).stdout.trim();
  f.calls.length = 0;
  await f.fetchMain();
  const network = f.calls.find((call) => call.credentialed)!;
  expect(network.args.slice(0, 2)).toEqual(["--git-dir", f.persistent]);
  expect(network.args).toContain("--prune");
  expect(f.calls.some((call) => call.args[0] === "init")).toBe(false);
  await exec("git", ["--git-dir", f.persistent, "cat-file", "-e", `${base}^{commit}`]);
  expect(await f.git("rev-parse", "refs/paws/upstream-main")).toBe(advanced);
});

test("calls for one repository run one after the other, other repositories in parallel", async () => {
  const f = await fixture();
  const gates: (() => void)[] = [];
  const order: string[] = [];
  const gated: GitExec = async (args, options) => {
    if (options.env.PAWS_GITHUB_TOKEN !== undefined) {
      const name = args.find((arg) => arg.startsWith("https://"))!;
      order.push(`start ${name}`);
      await new Promise<void>((resolve) => gates.push(resolve));
      order.push(`end ${name}`);
    }
    return f.fake(args, options);
  };
  const run = publicationExec(gated, undefined, f.store);
  const fetch = (remote: string) =>
    run([...PREFIX, "fetch", remote, "+refs/heads/main:refs/paws/upstream-main"], {
      cwd: f.worktree,
      env: gitEnv(token),
    });
  const calls = [fetch(WIDGETS), fetch(WIDGETS), fetch(GADGETS)];
  const until = async (count: number) => {
    for (let i = 0; i < 200 && gates.length < count; i++) await Bun.sleep(10);
  };
  await until(2);
  await Bun.sleep(100);
  expect([...order].sort()).toEqual([`start ${GADGETS}`, `start ${WIDGETS}`]);
  gates.splice(0).forEach((open) => open());
  await until(1);
  expect(order.filter((entry) => entry === `start ${WIDGETS}`)).toHaveLength(2);
  gates.splice(0).forEach((open) => open());
  await Promise.all(calls);
  expect(order.indexOf(`start ${WIDGETS}`, order.indexOf(`end ${WIDGETS}`))).toBeGreaterThan(
    order.indexOf(`end ${WIDGETS}`),
  );
});

test("a call aborted while it waits for the repository stops without running", async () => {
  const f = await fixture();
  let open: () => void = () => undefined;
  let started: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => (started = resolve));
  let network = 0;
  const gated: GitExec = async (args, options) => {
    if (options.env.PAWS_GITHUB_TOKEN !== undefined && network++ === 0) {
      started();
      await new Promise<void>((resolve) => (open = resolve));
    }
    return f.fake(args, options);
  };
  const run = publicationExec(gated, undefined, f.store);
  const fetch = (signal?: AbortSignal) =>
    run([...PREFIX, "fetch", WIDGETS, "+refs/heads/main:refs/paws/upstream-main"], {
      cwd: f.worktree,
      env: gitEnv(token),
      signal,
    });
  const first = fetch();
  await holding;
  const controller = new AbortController();
  const waiting = fetch(controller.signal);
  const third = fetch();
  controller.abort(new Error("acme stop"));
  await expect(waiting).rejects.toThrow("acme stop");
  expect(network).toBe(1);
  open();
  await Promise.all([first, third]);
  expect(network).toBe(2);
});

for (const damage of ["missing", "corrupt", "missing objects", "stale lock"] as const) {
  test(`a ${damage} publication repository is rebuilt and the push starts from empty`, async () => {
    const f = await fixture();
    await f.commit("first");
    await f.push("paws/acme-1");
    const marker = path.join(f.persistent, "marker");
    await writeFile(marker, "");
    if (damage === "missing") await rm(f.persistent, { recursive: true });
    if (damage === "corrupt") await writeFile(path.join(f.persistent, "HEAD"), "garbage\n");
    if (damage === "missing objects") {
      await rm(path.join(f.persistent, "objects"), { recursive: true });
      await exec("git", ["init", "--bare", "--template=", path.join(f.root, "empty.git")]);
      await exec("cp", ["-r", path.join(f.root, "empty.git", "objects"), f.persistent]);
    }
    if (damage === "stale lock") {
      const child = Bun.spawn(["true"]);
      await child.exited;
      await writeFile(`${f.persistent}.lock`, String(child.pid));
    }
    f.calls.length = 0;
    const second = await f.commit("second");
    await f.push("paws/acme-1");
    const created = bundleCreates(f.calls);
    expect(created.at(-1)!.args.filter((arg) => arg.startsWith("^"))).toEqual([]);
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(await Bun.file(`${f.persistent}.lock`).exists()).toBe(false);
    await exec("git", ["--git-dir", f.persistent, "cat-file", "-e", `${second}^{commit}`]);
    const remote = f.remotes[WIDGETS]!;
    expect(
      (
        await exec("git", ["--git-dir", remote, "rev-parse", "refs/heads/paws/acme-1"])
      ).stdout.trim(),
    ).toBe(second);
  });
}

test("a remote that is not an HTTPS GitHub repository keeps the empty temporary repository", async () => {
  const f = await fixture();
  await f.commit("first");
  const run = publicationExec(f.fake, undefined, f.store);
  await run([...PREFIX, "push", f.remotes[WIDGETS]!, "HEAD:refs/heads/paws/acme-1"], {
    cwd: f.worktree,
    env: gitEnv(),
  });
  expect(await Bun.file(path.join(f.store, "acme")).exists()).toBe(false);
  expect(f.calls.find((call) => call.args[0] === "init")!.args.at(-1)).toContain(
    "paws-publication-",
  );
});

test("a partial-clone candidate and a fetch by object id keep the temporary repository", async () => {
  const f = await fixture();
  const head = await f.commit("first");
  await f.git("config", "extensions.partialclone", "origin");
  await f.push("paws/acme-1");
  expect(
    (
      await exec("git", ["--git-dir", f.remotes[WIDGETS]!, "rev-parse", "refs/heads/paws/acme-1"])
    ).stdout.trim(),
  ).toBe(head);
  expect(f.calls.find((call) => call.credentialed)!.args).toContain("--no-thin");
  await f.git("config", "--unset", "extensions.partialclone");
  await f.publication([...PREFIX, "fetch", WIDGETS, head], {
    cwd: f.worktree,
    env: gitEnv(token),
  });
  expect(await Bun.file(path.join(f.persistent, "HEAD")).exists()).toBe(false);
  for (const call of f.calls.filter((entry) => entry.credentialed))
    expect(call.args[1]).toContain("paws-publication-");
});

test("a candidate ref pushed from a bare mirror bundles that ref alone", async () => {
  const f = await fixture();
  const candidate = await f.commit("candidate");
  const mirror = path.join(f.root, "mirror.git");
  await exec("git", ["clone", "--bare", "--quiet", f.worktree, mirror]);
  await exec("git", ["--git-dir", mirror, "branch", "unrelated", candidate]);
  await exec("git", ["--git-dir", mirror, "update-ref", "refs/paws/candidates/ACME-1", candidate]);
  await exec("git", ["--git-dir", mirror, "update-ref", "HEAD", `${candidate}~1`]);

  await f.publication(
    [...PREFIX, "push", WIDGETS, "refs/paws/candidates/ACME-1:refs/heads/paws/acme-1"],
    { cwd: mirror, env: gitEnv(token) },
  );

  const [created] = bundleCreates(f.calls);
  expect(created!.args).toContain("refs/paws/candidates/ACME-1");
  expect(created!.args).not.toContain("--branches");
  const pushed = f.calls.find((call) => call.args.includes("push"))!;
  expect(pushed.args.at(-1)).toBe("HEAD:refs/heads/paws/acme-1");
  const remote = f.remotes[WIDGETS]!;
  expect(
    (await exec("git", ["--git-dir", remote, "rev-parse", "refs/heads/paws/acme-1"])).stdout.trim(),
  ).toBe(candidate);
  expect(
    (await exec("git", ["--git-dir", remote, "branch", "--list", "unrelated"])).stdout.trim(),
  ).toBe("");
});

async function moveMain(f: Awaited<ReturnType<typeof fixture>>) {
  const upstream = path.join(f.root, "upstream");
  await exec("git", ["clone", "--quiet", f.remotes[WIDGETS]!, upstream]);
  await writeFile(path.join(upstream, "other"), "advance\n");
  await exec("git", ["add", "."], { cwd: upstream });
  await exec("git", ["commit", "-m", "advance main"], { cwd: upstream });
  await exec("git", ["push", "origin", "main"], { cwd: upstream });
  await f.fetchMain();
}

async function rebaseDetached(f: Awaited<ReturnType<typeof fixture>>) {
  await f.git("checkout", "--quiet", "--detach");
  await f.git("rebase", "--quiet", "refs/paws/upstream-main");
  return f.git("rev-parse", "HEAD");
}

async function remoteBranch(f: Awaited<ReturnType<typeof fixture>>, branch: string) {
  return (
    await exec("git", ["--git-dir", f.remotes[WIDGETS]!, "rev-parse", `refs/heads/${branch}`])
  ).stdout.trim();
}

test("a detached head rebased onto a moved main is staged when every branch is known", async () => {
  const f = await fixture();
  await f.commit("first");
  await f.push("paws/acme-1");
  await moveMain(f);
  const rebased = await rebaseDetached(f);

  await f.push("paws/acme-1", WIDGETS, true);

  expect(await remoteBranch(f, "paws/acme-1")).toBe(rebased);
});

test("a detached rebased head is staged when its branches are objects the repository already has", async () => {
  const f = await fixture();
  await f.commit("first");
  await f.push("paws/acme-1");
  const other = path.join(f.root, "other");
  await exec("git", ["clone", "--quiet", f.remotes[WIDGETS]!, other]);
  await writeFile(path.join(other, "gadget"), "acme-2\n");
  await exec("git", ["add", "."], { cwd: other });
  await exec("git", ["commit", "-m", "acme-2"], { cwd: other });
  await f.publication([...PREFIX, "push", WIDGETS, "HEAD:refs/heads/paws/acme-2"], {
    cwd: other,
    env: gitEnv(token),
  });
  await moveMain(f);
  const rebased = await rebaseDetached(f);
  f.calls.length = 0;

  await f.push("paws/acme-1", WIDGETS, true).catch(() => undefined);

  const fetched = f.calls.find((call) => call.args.includes("fetch"))!;
  expect(fetched.args.find((arg) => arg.endsWith("candidate.bundle"))).toBeDefined();
  expect(await remoteBranch(f, "paws/acme-1")).toBe(rebased);
});

for (const failures of [1, 2]) {
  test(`a head the publication repository lacks ${failures === 1 ? "rebuilds it once and pushes" : "twice fails the push before any network call"}`, async () => {
    const f = await fixture();
    await f.commit("first");
    await f.push("paws/acme-1");
    const marker = path.join(f.persistent, "marker");
    await writeFile(marker, "");
    const head = await f.commit("second");
    let refused = 0;
    let network = 0;
    const lacking: GitExec = async (args, options) => {
      if (options.env.PAWS_GITHUB_TOKEN !== undefined) network++;
      if (args.includes("update-ref") && args.includes(f.persistent) && refused < failures) {
        refused++;
        throw new GitCommandError(
          args,
          `fatal: update_ref failed for ref 'HEAD': cannot update ref 'HEAD': trying to write ref 'HEAD' with nonexistent object ${head}\n`,
        );
      }
      return f.fake(args, options);
    };
    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    const push = publicationExec(
      lacking,
      undefined,
      f.store,
    )([...PREFIX, "push", WIDGETS, "HEAD:refs/heads/paws/acme-1"], {
      cwd: f.worktree,
      env: gitEnv(token),
    });
    try {
      if (failures === 1) {
        await push;
        expect(await remoteBranch(f, "paws/acme-1")).toBe(head);
        expect(await Bun.file(marker).exists()).toBe(false);
      } else {
        const error = await push.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(PublicationStagingError);
        expect(error).toHaveProperty(
          "stderr",
          expect.stringContaining("Paws could not stage the candidate for publication: fatal: "),
        );
        expect(isPublicationStagingFailure(new Error("Zzyzx", { cause: error }))).toBe(true);
        expect(network).toBe(0);
      }
    } finally {
      restore();
    }
    expect(refused).toBe(failures);
    expect(lines.filter((line) => line.includes(head))).toEqual([
      `publication: paws/acme-1 staged ${head}, an object the publication repository lacks; rebuilding it and staging once more`,
    ]);
  });
}

test("a rebuild replaces the old repository while another process still removes files from it", async () => {
  const f = await fixture();
  await f.commit("first");
  await f.push("paws/acme-1");
  const marker = path.join(f.persistent, "marker");
  await writeFile(marker, "");
  const loose = path.join(f.persistent, "objects", "loose");
  await mkdir(loose);
  await Promise.all(
    Array.from({ length: 2000 }, (_, i) => writeFile(path.join(loose, `object-${i}`), "")),
  );
  const head = await f.commit("second");
  let maintenance: ChildProcess | undefined;
  const lacking: GitExec = async (args, options) => {
    if (args.includes("update-ref") && args.includes(f.persistent) && !maintenance) {
      maintenance = spawn("sh", ["-c", 'for i in $(seq 0 1999); do rm -f "object-$i"; done'], {
        cwd: loose,
      });
      throw new GitCommandError(
        args,
        `fatal: update_ref failed for ref 'HEAD': cannot update ref 'HEAD': trying to write ref 'HEAD' with nonexistent object ${head}\n`,
      );
    }
    return f.fake(args, options);
  };

  await publicationExec(
    lacking,
    undefined,
    f.store,
  )([...PREFIX, "push", WIDGETS, "HEAD:refs/heads/paws/acme-1"], {
    cwd: f.worktree,
    env: gitEnv(token),
  });
  if (maintenance!.exitCode === null) await once(maintenance!, "exit");

  expect(await remoteBranch(f, "paws/acme-1")).toBe(head);
  expect(await Bun.file(marker).exists()).toBe(false);
  expect(await readdir(path.join(f.persistent, "objects"))).not.toContain("loose");
});
