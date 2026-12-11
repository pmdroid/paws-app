import { runGitHubGit } from "../github";
import { fetchMissingObjects } from "../runner-repositories";

const BUNDLE_SIZE_LIMIT = 536_870_912;

export class MissingObjectsError extends Error {
  constructor(
    readonly objects: string[],
    readonly commit: string,
    reason: string,
  ) {
    super(
      `Commit ${commit} needs ${objects.length} object(s) the runner does not have and could not fetch (${reason}): ${objects.slice(0, 5).join(", ")}`,
    );
    this.name = "MissingObjectsError";
  }
}

export async function fillMissingObjects(input: {
  worktree: string;
  head: string;
  bases: string[];
  remoteUrl: string;
  token: string | undefined;
  env: Record<string, string>;
  signal?: AbortSignal;
  fetch?: (objects: string[]) => Promise<void>;
}): Promise<string[]> {
  const git = async (args: string[], stdin?: string) => {
    const child = Bun.spawn(["/usr/bin/git", "-C", input.worktree, ...args], {
      env: { ...input.env, GIT_NO_LAZY_FETCH: "1" },
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  };
  const range = [input.head, ...input.bases.map((base) => `^${base}`)];
  const fetch =
    input.fetch ??
    (async (objects: string[]) => {
      if (!input.token) throw new Error("no GitHub read token");
      await runGitHubGit({
        operation: "fetch",
        remoteUrl: input.remoteUrl,
        token: input.token,
        cwd: input.worktree,
        dest: ".",
        objects,
        env: input.env,
        signal: input.signal,
      });
    });
  let pending: string[] = [];
  let size = 0;
  try {
    return await fetchMissingObjects(
      git,
      [range],
      async (objects) => {
        pending = objects;
        await fetch(objects);
        const sizes = await git(["cat-file", "--batch-check=%(objectsize)"], objects.join("\n"));
        if (sizes.code !== 0 || / missing$/m.test(sizes.stdout))
          throw new Error("the remote did not send every object");
        size += sizes.stdout
          .split("\n")
          .filter(Boolean)
          .reduce((sum, line) => sum + (Number(line) || 0), 0);
        if (size > BUNDLE_SIZE_LIMIT)
          throw new Error("the missing objects exceed the bundle size limit");
      },
      input.signal,
    );
  } catch (error) {
    input.signal?.throwIfAborted();
    if (pending.length === 0) throw error;
    const missing = new Set(pending);
    const logged = await git([
      "log",
      "--reverse",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "--format=%H",
      ...range,
    ]);
    let commit = input.head;
    let current = "";
    for (const line of logged.stdout.split("\n")) {
      if (/^[a-f0-9]{40}$/.test(line)) current = line;
      else if (line.startsWith(":") && missing.has(line.split(/\s/)[3] ?? "")) {
        commit = current;
        break;
      }
    }
    throw new MissingObjectsError(
      pending,
      commit,
      (error instanceof Error ? error.message : String(error))
        .trim()
        .split("\n")[0]
        ?.slice(0, 500) ?? "fetch failed",
    );
  }
}
