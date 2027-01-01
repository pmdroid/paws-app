import { existsSync } from "node:fs";
import path from "node:path";
import { defaultGitExec, redact, withCredential } from "./git";
import { relayAccess } from "./publication";
import { GitCommandError } from "./types";

const MALFORMED_TOKEN_MESSAGE = "The GitHub token is malformed.";

export async function runGitHubGit(input: {
  operation: "clone" | "fetch" | "push";
  remoteUrl: string;
  token: string | null;
  username?: string;
  cwd: string;
  dest?: string;
  refspec?: string;
  lease?: string;
  filter?: string;
  objects?: string[];
  env?: NodeJS.ProcessEnv;
  gitBin?: string;
  signal?: AbortSignal;
}): Promise<void> {
  input.signal?.throwIfAborted();
  const relay = input.token === null ? relayAccess(input.remoteUrl) : null;
  if (relay) return runGitHubGit({ ...input, ...relay, username: "paws" });
  if (input.token !== null && /\s/.test(input.token)) throw new Error(MALFORMED_TOKEN_MESSAGE);
  assertCleanRemote(input.remoteUrl, input.token);
  const gitExec = defaultGitExec(input.gitBin ?? trustedGitBin(input.env));
  await withCredential(
    input.token,
    gitExec,
    async (helper) => {
      let args: string[];
      let cwd = input.cwd;
      if (input.operation === "clone") {
        if (!input.dest) throw new Error("clone needs a destination");
        args = [
          "clone",
          "--bare",
          ...(input.filter ? [`--filter=${input.filter}`] : []),
          input.remoteUrl,
          path.resolve(input.cwd, input.dest),
        ];
      } else if (input.operation === "fetch") {
        if (!input.dest) throw new Error("fetch needs a git dir");
        cwd = path.resolve(input.cwd, input.dest);
        args = input.objects
          ? [
              "fetch",
              "--no-tags",
              "--no-write-fetch-head",
              "--recurse-submodules=no",
              input.remoteUrl,
              ...input.objects.map((object) => {
                if (!/^[a-f0-9]{40,64}$/.test(object)) throw new Error("invalid object id");
                return object;
              }),
            ]
          : [
              "fetch",
              ...(input.filter ? [`--filter=${input.filter}`] : []),
              input.remoteUrl,
              input.refspec ?? "+refs/heads/*:refs/heads/*",
            ];
      } else {
        if (!input.refspec) throw new Error("push needs a refspec");
        // Invariant: An empty lease is kept: Git reads `<ref>:` as "the ref must not exist yet".
        args =
          input.lease !== undefined
            ? [
                "push",
                `--force-with-lease=${input.refspec.split(":")[1]}:${input.lease}`,
                input.remoteUrl,
                input.refspec,
              ]
            : ["push", input.remoteUrl, input.refspec];
      }
      try {
        await helper.exec([...helper.argsPrefix, ...args], {
          cwd,
          env: helper.env,
          signal: input.signal,
        });
      } catch (error) {
        const detail = error instanceof GitCommandError ? error.stderr : String(error);
        throw new Error(redact(input.token ?? "", detail), { cause: error });
      }
    },
    { tokenInFile: true, username: input.username },
  );
}

function trustedGitBin(env: NodeJS.ProcessEnv | undefined): string {
  for (const dir of (env?.PATH ?? "/usr/bin:/bin").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const bin = path.join(dir, "git");
    if (existsSync(bin)) return bin;
  }
  return "/usr/bin/git";
}

function assertCleanRemote(remoteUrl: string, token: string | null): void {
  if ((token !== null && remoteUrl.includes(token)) || /\/\/[^/\s@]+@/.test(remoteUrl)) {
    throw new Error("refusing a remote URL that contains credentials");
  }
}
