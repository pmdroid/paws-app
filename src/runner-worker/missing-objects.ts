import { runGitHubGit } from "../git";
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
  remoteUrl: string | undefined;
  env: Record<string, string>;
  signal?: AbortSignal;
  fetch?: (objects: string[]) => Promise<void>;
  verifyComplete?: boolean;
}): Promise<string[]> {
  const git = async (args: string[], stdin?: string) => {
    const child = Bun.spawn(["/usr/bin/git", "-C", input.worktree, ...args], {
      env: { ...input.env, GIT_NO_LAZY_FETCH: "1" },
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      stdout: "pipe",
      stderr: "pipe",
      ...(input.signal ? { signal: input.signal } : {}),
    });
    async function read(stream: ReadableStream<Uint8Array>, limit: number) {
      if (!input.verifyComplete) return new Response(stream).text();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of stream) {
        bytes += chunk.byteLength;
        if (bytes > limit) {
          child.kill();
          throw new Error("History verification exceeded its listing limit.");
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, bytes).toString("utf8");
    }
    const [stdout, stderr, code] = await Promise.all([
      read(child.stdout, 10 * 1024 * 1024),
      read(child.stderr, 65536),
      child.exited,
    ]);
    return { code, stdout, stderr };
  };
  const range = [input.head, ...input.bases.map((base) => `^${base}`)];
  const fetch =
    input.fetch ??
    (async (objects: string[]) => {
      if (!input.remoteUrl) throw new Error("no address to read from");
      await runGitHubGit({
        operation: "fetch",
        remoteUrl: input.remoteUrl,
        token: null,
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
    const filled = await fetchMissingObjects(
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
    if (input.verifyComplete) {
      const verified = await git([
        "rev-list",
        "--objects",
        "--no-object-names",
        "--missing=error",
        ...range,
      ]);
      if (verified.code !== 0) throw new Error("The required Git history is incomplete.");
    }
    return filled;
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
