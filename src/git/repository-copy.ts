import { execFile } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { promisify } from "node:util";
import { isTransientGitError, type RepositoryAccess, type RepositoryId } from "../core";
import { defaultGitExec, redact, withCredential } from "./git";
import { readyValue, RepositoryUnavailableError } from "./host-answer";
import { sharedGitTempDirectory } from "./temp";
import { GitCommandError } from "./types";

const exec = promisify(execFile);
const NETWORK_TIMEOUT_MS = 120_000;
const OUTPUT_MAX_BYTES = 256 * 1024 * 1024;
// Why: Every fetch leaves a pack behind, and Git slows down with hundreds of them.
const FETCHES_PER_COPY = 200;
const REFUSED =
  /returned error: 4(?!29)\d\d|authentication failed|could not read (?:username|password)|permission denied/i;
const ABSENT = /not our ref|couldn't find remote ref|repository .*not found|does not exist/i;
export const COPY_MAIN_REF = "refs/paws/upstream-main";

export type RepositorySource = { access: RepositoryAccess; repository: RepositoryId };

export type RepositoryCopy = {
  readonly dir: string;
  // Why: Git gets missing objects from the host by itself, but only when it can sign in.
  readonly env: Record<string, string>;
  git(args: string[]): Promise<string>;
  readMain(): Promise<string>;
  readCommits(commits: readonly string[]): Promise<void>;
  /* Invariant: Reads the files' names and IDs, not what is in them. */
  readTrees(commits: readonly string[]): Promise<void>;
  readBlobs(objects: readonly string[]): Promise<Uint8Array[]>;
};

type Stored = {
  dir: string;
  mainRead: boolean;
  commits: Set<string>;
  uses: number;
  fetches: number;
  fetching: Promise<unknown>;
};

const copies = new Map<string, Promise<Stored>>();
const directories = new Set<string>();
export function removeRepositoryCopies(): void {
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
}
process.once("exit", removeRepositoryCopies);

/* Security: The host answers for this caller's sign-in every time, also when the copy is there. */
export async function readRepositoryCopy<T>(
  source: RepositorySource,
  signal: AbortSignal | undefined,
  read: (copy: RepositoryCopy) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const access = readyValue(
    await source.access.gitAccess(source.repository, "read", signal ? { signal } : {}),
  );
  const stored = await useCopy(access.url);
  try {
    return await withCredential(
      access.signIn?.token ?? null,
      defaultGitExec(),
      ({ argsPrefix, env }) =>
        read(
          repositoryCopy(stored, {
            env: { ...definedEntries(env), ...configEnv(argsPrefix) },
            token: access.signIn?.token ?? "",
            signal,
          }),
        ),
      access.signIn ? { username: access.signIn.username } : {},
    );
  } finally {
    stored.uses -= 1;
    if (stored.uses === 0 && stored.fetches >= FETCHES_PER_COPY) await discard(access.url, stored);
  }
}

async function useCopy(url: string): Promise<Stored> {
  for (;;) {
    const pending = copies.get(url);
    const known = await pending?.catch(() => null);
    if (copies.get(url) !== pending) continue;
    if (known && existsSync(known.dir)) {
      known.uses += 1;
      return known;
    }
    const created = createCopy(url);
    copies.set(url, created);
    try {
      await created;
    } catch (error) {
      if (copies.get(url) === created) copies.delete(url);
      throw error;
    }
  }
}

async function createCopy(url: string): Promise<Stored> {
  const dir = await sharedGitTempDirectory("paws-copy-");
  directories.add(dir);
  const run = (args: string[]) => gitOutput(["-C", dir, ...args], { env: BARE_ENV, token: "" });
  await run(["init", "--quiet", "--bare", "--template="]);
  for (const [key, value] of [
    ["core.repositoryformatversion", "1"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.url", url],
    ["remote.origin.promisor", "true"],
    ["remote.origin.partialclonefilter", "blob:none"],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
  ] as const)
    await run(["config", key, value]);
  return {
    dir,
    mainRead: false,
    commits: new Set(),
    uses: 0,
    fetches: 0,
    fetching: Promise.resolve(),
  };
}

async function discard(url: string, stored: Stored): Promise<void> {
  const current = copies.get(url);
  if (current && (await current) === stored && stored.uses === 0 && copies.get(url) === current)
    copies.delete(url);
  else return;
  directories.delete(stored.dir);
  await rm(stored.dir, { recursive: true, force: true });
}

const BARE_ENV = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };

function repositoryCopy(
  stored: Stored,
  signedIn: { env: Record<string, string>; token: string; signal: AbortSignal | undefined },
): RepositoryCopy {
  const { dir } = stored;
  const { env, token, signal } = signedIn;
  const git = (args: string[]) =>
    gitOutput(["-C", dir, "--no-replace-objects", ...args], { env, token, signal });
  const fetch = (args: string[], objects?: readonly string[]) => {
    const next = stored.fetching.then(async () => {
      stored.fetches += 1;
      await gitOutput(
        [
          ...["-C", dir, "-c", `fetch.negotiationAlgorithm=${objects ? "noop" : "default"}`],
          ...["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no"],
          ...(objects ? [...args, "--stdin", "origin"] : args),
        ],
        { env, token, signal, input: objects?.map((object) => `${object}\n`).join("") },
      );
    });
    stored.fetching = next.catch(() => undefined);
    return next;
  };
  // Why: Without this setting Git would get each missing object with a call of its own.
  const offline = (args: string[], ids: readonly string[]) =>
    gitOutput(["-C", dir, ...args], {
      env: { ...env, GIT_NO_LAZY_FETCH: "1" },
      token,
      signal,
      input: ids.map((id) => `${id}\n`).join(""),
    });
  const missingTrees = async (trees: string[]): Promise<string[]> => {
    const walk = ["rev-list", "--objects", "--missing=print", "--filter=blob:none", "--stdin"];
    try {
      const listed = await offline(walk, trees);
      return listed
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .map((line) => line.slice(1));
    } catch {
      signal?.throwIfAborted();
      if (trees.length <= 1) return trees;
      const missing: string[] = [];
      for (const tree of trees) missing.push(...(await missingTrees([tree])));
      return missing;
    }
  };
  const fetchMain = async () => {
    await fetch(["--filter=tree:0", "origin", `+refs/heads/main:${COPY_MAIN_REF}`]);
    stored.mainRead = true;
  };
  return {
    dir,
    env,
    git,
    async readMain() {
      await fetchMain();
      return (await git(["rev-parse", COPY_MAIN_REF])).trim();
    },
    async readCommits(commits) {
      const unread = () =>
        [...new Set(commits.map(objectId))].filter((sha) => !stored.commits.has(sha));
      if (unread().length === 0) return;
      // Why: Git then only sends what main doesn't have.
      if (!stored.mainRead)
        await fetchMain().catch((error: unknown) => {
          if (!(error instanceof GitCommandError)) throw error;
        });
      const listed = await offline(["cat-file", "--batch-check"], unread()).catch(() => "");
      for (const [, sha = ""] of listed.matchAll(/^([0-9a-f]+) commit /gm)) stored.commits.add(sha);
      const wanted = unread();
      if (wanted.length === 0) return;
      const refs = wanted.map((sha) => `+${sha}:refs/paws/commits/${sha}`);
      await fetch(["--filter=blob:none", "origin", ...refs]);
      for (const sha of wanted) stored.commits.add(sha);
    },
    async readTrees(commits) {
      const wanted = [...new Set(commits.map(objectId))];
      if (wanted.length === 0) return;
      const listed = await git(["log", "--no-walk", "--format=%T", ...wanted]);
      const trees = [...new Set(listed.split("\n").filter(Boolean))];
      const missing = new Set(await missingTrees(trees));
      if (missing.size > 0) await fetch(["--filter=blob:none"], [...missing]);
    },
    async readBlobs(objects) {
      const wanted = objects.map(objectId);
      if (wanted.length > 1) await fetch(["--filter=blob:none"], [...new Set(wanted)]);
      const blobs: Uint8Array[] = [];
      for (const object of wanted)
        blobs.push(await gitBytes(["-C", dir, "cat-file", "blob", object], { env, token, signal }));
      return blobs;
    },
  };
}

export function isAbsentFromRepository(error: unknown): boolean {
  return error instanceof GitCommandError && ABSENT.test(error.stderr);
}

function objectId(id: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(id)) throw new Error("Invalid Git object ID");
  return id.toLowerCase();
}

type RunOptions = {
  env: Record<string, string>;
  token: string;
  signal?: AbortSignal | undefined;
  input?: string | undefined;
};

async function gitOutput(args: string[], options: RunOptions): Promise<string> {
  return (await gitBytes(args, options)).toString("utf8");
}

async function gitBytes(args: string[], options: RunOptions): Promise<Buffer> {
  const { signal, token } = options;
  signal?.throwIfAborted();
  try {
    const running = exec("/usr/bin/git", args, {
      env: options.env,
      encoding: "buffer",
      maxBuffer: OUTPUT_MAX_BYTES,
      timeout: NETWORK_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    });
    running.child.stdin?.on("error", () => {}).end(options.input);
    return (await running).stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const failed = error as { stderr?: Buffer; killed?: boolean };
    const stderr = redact(token, failed.stderr?.toString("utf8").trim() || String(error));
    if (failed.killed) throw new RepositoryUnavailableError("Git took too long to answer.");
    const asked = args.includes("fetch") || stderr.includes("promisor remote");
    const status = /returned error: (\d{3})/.exec(stderr)?.[1];
    if (isTransientGitError(stderr) || (asked && !REFUSED.test(stderr) && !ABSENT.test(stderr)))
      throw new RepositoryUnavailableError(status ? `HTTP ${status}` : stderr);
    throw new GitCommandError(args, stderr, stderr);
  }
}

function configEnv(argsPrefix: readonly string[]): Record<string, string> {
  const settings = argsPrefix.filter((arg) => arg !== "-c");
  return {
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(
      settings.flatMap((setting, index) => {
        const at = setting.indexOf("=");
        return [
          [`GIT_CONFIG_KEY_${index}`, setting.slice(0, at)],
          [`GIT_CONFIG_VALUE_${index}`, setting.slice(at + 1)],
        ];
      }),
    ),
  };
}

function definedEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}
