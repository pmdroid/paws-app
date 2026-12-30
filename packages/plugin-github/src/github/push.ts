import { CodeHostError } from "../../../../src/plugins/api";
import { journalCaught } from "../runtime";
import {
  gitFailureReason,
  withCredential,
  remoteRefSha,
  isPushOutage,
  isGitCommandError,
  type GitExec,
} from "../git";
import { BranchMovedError } from "../host-fault";

type PushInput = {
  worktree: string;
  ref?: string;
  url: string;
  branch: string;
  token: string;
  gitExec: GitExec;
  sleep?: (ms: number) => Promise<void>;
};

export async function pushWithLease(
  input: PushInput & { head?: string; expected: string | null },
): Promise<void> {
  const known = await currentRemote(input);
  if (input.head !== undefined && known === input.head) return;
  if (known !== undefined && known !== input.expected)
    throw new BranchMovedError(input.branch, known);
  try {
    await withCredential(
      input.token,
      input.gitExec,
      async (helper) => {
        const args = [...helper.argsPrefix, "push"];
        args.push(`--force-with-lease=refs/heads/${input.branch}:${input.expected ?? ""}`);
        args.push(input.url, `${input.ref ?? "HEAD"}:refs/heads/${input.branch}`);
        await helper.exec(args, { cwd: input.worktree, env: helper.env });
      },
      { sleep: input.sleep },
    );
  } catch (error) {
    if (isGitCommandError(error) && /\(stale info\)/.test(error.stderr)) {
      const tip = await currentRemote(input);
      if (input.head !== undefined && tip === input.head) return;
      throw new BranchMovedError(input.branch, tip ?? null);
    }

    if (isGitCommandError(error) && isPushOutage(error.stderr))
      throw new CodeHostError("push_outage", gitFailureReason(input.token, error));
    throw error;
  }
}

async function currentRemote(input: PushInput): Promise<string | null | undefined> {
  try {
    return await remoteBranchSha(input);
  } catch (error) {
    journalCaught(
      gitFailureReason(input.token, error),
      "push.currentRemote",
      null,
      "remote branch unread; pushing",
    );
    return undefined;
  }
}

// Security: The token a push used, as a denial names it. Never the token itself.
export type PushTokenLabel = {
  owner: string;
  repo: string;
  installationId?: string;
};

export function pushDenial(stderr: string, token: PushTokenLabel): string | null {
  const scope = `${token.owner}/${token.repo}`;
  const installation = token.installationId ? ` (installation ${token.installationId})` : "";
  const name = `the GitHub App push token for ${scope}${installation}`;
  const workflow = /refusing to allow a GitHub App to create or update workflow `([^`]+)`/.exec(
    stderr,
  );
  if (workflow)
    return `GitHub denied ${name}: it lacks the "workflows" permission needed to push a change to ${workflow[1]}`;
  const denied = /Permission to (\S+?)(?:\.git)? denied to (\S+?)\.?\s*$/m.exec(stderr);
  if (!denied && !/returned error: 403\b/.test(stderr)) return null;
  const target = denied?.[1];
  const actor = denied?.[2] ? ` acting as ${denied[2]}` : "";
  if (target && target.toLowerCase() !== scope.toLowerCase())
    return `GitHub denied ${name}${actor} with HTTP 403: the token is scoped to ${scope}, not ${target}`;
  return `GitHub denied ${name}${actor} with HTTP 403: it lacks "contents: write" on ${scope}`;
}

async function remoteBranchSha(input: PushInput): Promise<string | null> {
  const { url, worktree: cwd, token, gitExec, sleep } = input;
  return remoteRefSha({ url, ref: `refs/heads/${input.branch}`, cwd, token, gitExec, sleep });
}
