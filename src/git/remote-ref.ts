import { defaultGitExec, withCredential } from "./git";
import type { GitExec } from "./types";

export async function remoteRefSha(input: {
  url: string;
  ref: string;
  cwd: string;
  token: string | null;
  username?: string;
  tokenInFile?: boolean;
  gitExec?: GitExec;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string | null> {
  const { username, tokenInFile, sleep } = input;
  return withCredential(
    input.token,
    input.gitExec ?? defaultGitExec(),
    async (helper) => {
      const args = [...helper.argsPrefix, "ls-remote", input.url, input.ref];
      const { stdout } = await helper.exec(args, { cwd: input.cwd, env: helper.env });
      // Invariant: ls-remote matches the end of a name, so another ref can end in this one.
      const line = stdout.split("\n").find((entry) => entry.split("\t")[1] === input.ref);
      if (line === undefined) return null;
      const sha = line.split("\t")[0];
      if (!sha) throw new Error("ls-remote returned an empty sha");
      return sha;
    },
    { username, tokenInFile, sleep },
  );
}
