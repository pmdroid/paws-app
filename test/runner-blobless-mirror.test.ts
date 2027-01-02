import { afterEach, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../src/acp";
import { runGitHubGit } from "../src/git";
import type { RunnerJob } from "../src/runner-execution";
import { createRunnerRepositories } from "../src/runner-repositories";
import { landBundle } from "./run-bundle-fake";

const linux = process.platform === "linux" && process.getuid!() !== 0;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
};

type Call = { operation: string; token: string | null; filter?: string; objects?: string[] };

async function fixture(options: { fullMirror?: boolean; skipPrefetch?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-blobless-mirror-"));
  roots.push(root);
  const source = join(root, "source");
  const origin = join(root, "origin.git");
  const home = join(root, "home");
  mkdirSync(home);
  await git(["init", "-q", "-b", "main", source], { env });
  const blob = (content: Buffer | string) => {
    const bytes = Buffer.from(content);
    return Buffer.concat([Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from("\n")]);
  };
  const parts: Buffer[] = [];
  for (let index = 1; index <= 250; index++) {
    parts.push(
      Buffer.from(
        `commit refs/heads/main\ncommitter Fixture <fixture@example.com> ${1_700_000_000 + index} +0000\n`,
      ),
      blob(`commit ${index}`),
    );
    if (index === 1)
      parts.push(Buffer.from("M 100644 inline big.bin\n"), blob(randomBytes(2_000_000)));
    else if (index === 2) parts.push(Buffer.from("M 100644 inline big.bin\n"), blob("small\n"));
    else parts.push(Buffer.from("M 100644 inline count.txt\n"), blob(`${index}\n`));
    parts.push(Buffer.from("\n"));
  }
  writeFileSync(join(root, "history.fi"), Buffer.concat(parts));
  const imported = Bun.spawn(["git", "-C", source, "fast-import", "--quiet"], {
    stdin: Bun.file(join(root, "history.fi")),
    env,
  });
  expect(await imported.exited).toBe(0);
  await git(["clone", "-q", "--bare", source, origin], { env });
  await git(["--git-dir", origin, "config", "uploadpack.allowFilter", "true"], { env });
  await git(["--git-dir", origin, "config", "uploadpack.allowAnySHA1InWant", "true"], { env });
  const rev = async (name: string) => (await git(["--git-dir", origin, "rev-parse", name])).trim();
  const mainSha = await rev("main");
  const baseSha = await rev("main~1");
  const oldBlob = await rev("main~249:big.bin");
  const lazyLog = join(root, "lazy.log");
  const refuse = join(root, "refuse-upload-pack");
  writeFileSync(refuse, `#!/bin/sh\necho lazy >> '${lazyLog}'\nexit 1\n`, { mode: 0o700 });
  const command: Extract<RunnerJob["command"], { type: "run" }> = {
    id: "cmd",
    type: "run",
    runnerId: "runner",
    workspaceId: "workspace",
    runId: "01J0000000000000000000RUN1",
    itemId: "item",
    generation: 1,
    issuedAt: 1,
    expiresAt: Date.now() + 60_000,
    profile: { agent: "claude", model: "fixture-model" },
    repository: { id: "acme/repo", baseSha, mainSha },
    prompt: "Implement",
    checkpointBot: {
      login: "paws-test[bot]",
      name: "Paws",
      email: "88+paws-test[bot]@users.noreply.github.com",
    },
  };
  const calls: Call[] = [];
  const repositories = createRunnerRepositories({
    root: join(root, "cache"),
    home,
    readUrl: async () => `file://${origin}`,
    async networkGit(input) {
      calls.push({
        operation: input.operation,
        token: input.token,
        ...(input.filter ? { filter: input.filter } : {}),
        ...(input.objects ? { objects: input.objects } : {}),
      });
      if (input.objects && options.skipPrefetch) return;
      if (input.operation !== "clone") {
        await runGitHubGit({ ...input, remoteUrl: origin });
        return;
      }
      const filter = input.filter && !options.fullMirror ? [`--filter=${input.filter}`] : [];
      await git(["clone", "-q", "--bare", ...filter, `file://${origin}`, input.dest!], { env });
      await git(["--git-dir", input.dest!, "config", "remote.origin.uploadpack", refuse], { env });
    },
  });
  const mirror = join(
    root,
    "cache",
    `${createHash("sha256").update("acme/repo").digest("hex")}.git`,
  );
  const inMirror = (args: string[]) =>
    Bun.spawnSync(["git", "--git-dir", mirror, ...args], {
      env: { ...env, GIT_NO_LAZY_FETCH: "1" },
    });
  const blobs = async (...tips: string[][]) => {
    const objects = new Set<string>();
    for (const tip of tips)
      for (const line of (await git(["--git-dir", origin, "rev-list", "--objects", ...tip])).split(
        "\n",
      ))
        if (line) objects.add(line.split(" ")[0]!);
    const typed = Bun.spawnSync(
      ["git", "--git-dir", origin, "cat-file", "--batch-check=%(objecttype) %(objectname)"],
      { stdin: Buffer.from(`${[...objects].join("\n")}\n`), env },
    );
    return typed.stdout
      .toString()
      .split("\n")
      .filter((line) => line.startsWith("blob "))
      .map((line) => line.slice(5))
      .sort();
  };
  const snapshotBlobs = () => blobs(["--max-count=200", baseSha], ["--max-count=200", mainSha]);
  const allBlobs = () => blobs(["--all"]);
  const missing = () =>
    inMirror(["rev-list", "--objects", "--no-object-names", "--missing=print", "--all"])
      .stdout.toString()
      .split("\n")
      .filter((line) => line.startsWith("?"))
      .map((line) => line.slice(1));
  const objectBytes = () =>
    Number(
      /size-pack: (\d+)/.exec(inMirror(["count-objects", "-v"]).stdout.toString())?.[1] ?? NaN,
    ) +
    Number(/^size: (\d+)/m.exec(inMirror(["count-objects", "-v"]).stdout.toString())?.[1] ?? NaN);
  const lazyFetches = () => (existsSync(lazyLog) ? readFileSync(lazyLog, "utf8") : "");
  return {
    root,
    origin,
    baseSha,
    mainSha,
    oldBlob,
    command,
    calls,
    repositories,
    mirror,
    inMirror,
    snapshotBlobs,
    allBlobs,
    missing,
    objectBytes,
    lazyFetches,
  };
}

test.skipIf(!linux)(
  "a fetch whose new blob deltas against a blob the mirror lacks asks for no blobs",
  async () => {
    const f = await fixture();
    const work = join(f.root, "work");
    const inWork = (...args: string[]) => git(["-C", work, ...args], { env });
    await git(["clone", "-q", f.origin, work], { env });
    const body = Array.from(
      { length: 3000 },
      (_, line) => `${line} ${randomBytes(12).toString("hex")}`,
    ).join("\n");
    writeFileSync(join(work, "delta.txt"), `${body}\n`);
    await inWork("add", ".");
    await inWork("commit", "-q", "-m", "delta base");
    await inWork("push", "-q", "origin", "main");
    const base = (await inWork("rev-parse", "HEAD:delta.txt")).trim();
    await git(["clone", "-q", "--bare", "--filter=blob:none", `file://${f.origin}`, f.mirror], {
      env,
    });
    chmodSync(f.mirror, 0o700);
    const refuse = join(f.root, "refuse-upload-pack");
    await git(["--git-dir", f.mirror, "config", "remote.origin.uploadpack", refuse], { env });
    writeFileSync(join(work, "delta.txt"), `${body}\nappended\n`);
    await inWork("commit", "-q", "-am", "delta on the blob the mirror lacks");
    await inWork("push", "-q", "origin", "main");
    const tip = (await inWork("rev-parse", "HEAD")).trim();

    const prepared = await f.repositories.prepare(f.command);

    expect(f.inMirror(["rev-parse", "refs/heads/main"]).stdout.toString().trim()).toBe(tip);
    expect(f.inMirror(["cat-file", "-e", base]).exitCode).not.toBe(0);
    expect(f.inMirror(["config", "--get-regexp", "promisor"]).stdout.toString().trim()).toBe(
      "remote.origin.promisor true",
    );
    expect(f.lazyFetches()).toBe("");
    rmSync(prepared.bundle, { force: true });
  },
);

test.skipIf(!linux)(
  "a snapshot bundles when main has moved on to a .gitattributes the mirror never fetched",
  async () => {
    const f = await fixture();
    await f.repositories.prepare(f.command);
    const work = join(f.root, "work");
    const inWork = (...args: string[]) => git(["-C", work, ...args], { env });
    await git(["clone", "-q", f.origin, work], { env });
    writeFileSync(join(work, ".gitattributes"), "*.json -diff\n");
    await inWork("add", ".");
    await inWork("commit", "-q", "-m", "attributes on a newer main");
    await inWork("push", "-q", "origin", "main");
    const attributes = (await inWork("rev-parse", "HEAD:.gitattributes")).trim();

    const prepared = await f.repositories.prepare({ ...f.command, id: "cmd-2" });

    expect(f.inMirror(["cat-file", "-e", attributes]).exitCode).not.toBe(0);
    expect(f.lazyFetches()).toBe("");
    expect(f.inMirror(["bundle", "list-heads", prepared.bundle]).exitCode).toBe(0);
    rmSync(prepared.bundle, { force: true });
  },
);

test.skipIf(!linux)(
  "a fresh mirror is a blobless partial clone that prefetches exactly the snapshot's blobs with the credential",
  async () => {
    const f = await fixture();
    const prepared = await f.repositories.prepare(f.command);
    expect(f.calls[0]).toEqual({
      operation: "clone",
      token: null,
      filter: "blob:none",
    });
    expect(f.inMirror(["config", "remote.origin.promisor"]).stdout.toString().trim()).toBe("true");
    expect(f.inMirror(["cat-file", "-e", f.oldBlob]).exitCode).not.toBe(0);
    const snapshot = await f.snapshotBlobs();
    expect(f.missing().sort()).toEqual(
      (await f.allBlobs()).filter((blob) => !snapshot.includes(blob)),
    );
    expect(f.missing()).toContain(f.oldBlob);
    expect(f.objectBytes()).toBeLessThan(500);
    const fetched = f.calls.filter((call) => call.objects);
    expect(fetched.length).toBeGreaterThan(0);
    for (const call of fetched) {
      expect(call).toMatchObject({ operation: "fetch", token: null });
      expect(call.objects!.length).toBeLessThanOrEqual(1_000);
    }
    expect(fetched.flatMap((call) => call.objects!).sort()).toEqual(await f.snapshotBlobs());
    expect(prepared.blobs).toBeDefined();
    expect(f.lazyFetches()).toBe("");
    rmSync(prepared.bundle, { force: true });
    if (prepared.blobs) rmSync(prepared.blobs, { force: true });

    f.calls.length = 0;
    const again = await f.repositories.prepare({ ...f.command, id: "cmd-2" });
    expect(f.calls).toEqual([{ operation: "fetch", token: null, filter: "blob:none" }]);
    expect(again.blobs).toBeDefined();
    expect(f.lazyFetches()).toBe("");
  },
  60_000,
);

test.skipIf(!linux)(
  "refreshing a blobless mirror asks for the new commits and for none of their files",
  async () => {
    const f = await fixture();
    await f.repositories.prepare(f.command);
    const work = join(f.root, "work");
    const inWork = (...args: string[]) => git(["-C", work, ...args], { env });
    await git(["clone", "-q", f.origin, work], { env });
    writeFileSync(join(work, "other.bin"), randomBytes(1_000));
    await inWork("add", ".");
    await inWork("commit", "-q", "-m", "another branch");
    await inWork("push", "-q", "origin", "HEAD:refs/heads/other");
    const tip = (await inWork("rev-parse", "HEAD")).trim();
    const blob = (await inWork("rev-parse", "HEAD:other.bin")).trim();
    // Why: A source that has lost the file fails every fetch that asks for it.
    rmSync(join(f.origin, "objects", blob.slice(0, 2), blob.slice(2)));

    await f.repositories.prepare({ ...f.command, id: "cmd-2" });

    expect(f.inMirror(["rev-parse", "refs/heads/other"]).stdout.toString().trim()).toBe(tip);
    expect(f.missing()).toContain(blob);
    expect(f.inMirror(["config", "--get-regexp", "promisor"]).stdout.toString().trim()).toBe(
      "remote.origin.promisor true",
    );
    expect(f.lazyFetches()).toBe("");
  },
  60_000,
);

test.skipIf(!linux)(
  "a snapshot whose blobs were not prefetched fails instead of fetching without the credential",
  async () => {
    const f = await fixture({ skipPrefetch: true });
    await expect(f.repositories.prepare(f.command)).rejects.toThrow();
    expect(f.calls.some((call) => call.objects)).toBe(true);
    expect(f.lazyFetches()).toBe("");
    const [blob] = await f.snapshotBlobs();
    Bun.spawnSync(["git", "--git-dir", f.mirror, "cat-file", "-p", blob!], { env });
    expect(f.lazyFetches()).toBe("lazy\n");
  },
  60_000,
);

test.skipIf(!linux)(
  "an existing full mirror keeps working unchanged and fetches no objects",
  async () => {
    const f = await fixture({ fullMirror: true });
    const first = await f.repositories.prepare(f.command);
    expect(f.inMirror(["config", "remote.origin.promisor"]).exitCode).not.toBe(0);
    expect(f.missing()).toEqual([]);
    expect(f.inMirror(["cat-file", "-s", f.oldBlob]).stdout.toString().trim()).toBe("2000000");
    expect(first.blobs).toBeDefined();
    expect(f.calls.filter((call) => call.objects)).toEqual([]);
    f.calls.length = 0;
    const again = await f.repositories.prepare({ ...f.command, id: "cmd-2" });
    expect(f.calls).toEqual([{ operation: "fetch", token: null }]);
    expect(again.blobs).toBeDefined();
  },
  60_000,
);

test.skipIf(!linux)(
  "rebasing a candidate in a blobless mirror reads only the objects it needs",
  async () => {
    const f = await fixture();
    await f.repositories.prepare(f.command);
    const work = join(f.root, "work");
    const commit = async (name: string) => {
      await git(["-C", work, "reset", "-q", "--hard", f.baseSha], { env });
      writeFileSync(join(work, name), `${name}\n`);
      await git(["-C", work, "add", name], { env });
      await git(["-C", work, "commit", "-q", "-m", name], { env });
      return (await git(["-C", work, "rev-parse", "HEAD"])).trim();
    };
    await git(["clone", "-q", "--branch", "main", f.origin, work], { env });
    const onto = await commit("theirs.txt");
    await git(["-C", work, "push", "-q", f.origin, "HEAD:refs/heads/paws/candidate"], { env });
    const sha = await commit("ours.txt");
    const path = join(f.root, "candidate.bundle");
    await git(["-C", work, "bundle", "create", "-q", path, "HEAD", `^${f.baseSha}`], { env });
    const rebased = await f.repositories.rebaseCandidate(
      f.command,
      { bundle: readFileSync(path), sha, onto },
      new AbortController().signal,
    );
    await landBundle(f.origin, rebased.bundle, rebased.sha, "refs/heads/paws/candidate");
    const files = ["diff", "--name-only", `${f.baseSha}..${rebased.sha}`];
    expect((await git(["--git-dir", f.origin, ...files])).trim().split("\n")).toEqual([
      "ours.txt",
      "theirs.txt",
    ]);
    expect(f.missing()).toContain(f.oldBlob);
    expect(f.lazyFetches()).toBe("");
    expect(f.calls.every(({ token }) => token === null)).toBe(true);
  },
  60_000,
);
