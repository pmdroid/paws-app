import { open, rm } from "node:fs/promises";
import path from "node:path";
import {
  acquireOperationToken,
  BranchMovedError,
  defaultGitExec,
  githubHttpsUrl,
  gitTempDirectory,
  pushBranch,
  readRef,
  runGitHubGit,
  type GitExec,
  type GitHubClient,
  type GitHubTokenProvider,
} from "../github";
import type { RunBundleReceipt, RunBundles } from "./store";

const STORED_BUNDLE = "refs/paws/stored-bundle";
const HIDDEN_REF = /^refs\/paws\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export type StoredBundlePublication = {
  bundles: Pick<RunBundles, "read">;
  client: GitHubClient;
  tokenProvider: GitHubTokenProvider;
  ref: string;
  expected: string | null;
  remoteUrl?: string;
  gitExec?: GitExec;
  beforePush?: (candidate: {
    git: (args: string[]) => Promise<string>;
    commits: string[];
  }) => Promise<void>;
};

export async function publishStoredBundle(
  receipt: RunBundleReceipt,
  input: StoredBundlePublication,
): Promise<{ ref: string; head: string }> {
  const hidden = input.ref.startsWith("refs/");
  if (hidden && (!HIDDEN_REF.test(input.ref) || input.ref.includes("..")))
    throw new Error("Only a branch or a hidden Paws ref can take a stored bundle");
  const [owner, repo, ...rest] = receipt.repository.split("/");
  if (!owner || !repo || rest.length) throw new Error("Run bundle repository is invalid");
  const target = hidden ? input.ref : `refs/heads/${input.ref}`;
  const github = { client: input.client, owner, repo, tokenProvider: input.tokenProvider };
  const head = receipt.candidateSha;
  const unchanged = async () => {
    const tip = await readRef({ ...github, ref: target });
    if (tip === head) return true;
    if (tip !== input.expected) throw new BranchMovedError(input.ref, tip);
    return false;
  };
  const result = { ref: input.ref, head };
  if (await unchanged()) return result;

  const remoteUrl = input.remoteUrl ?? githubHttpsUrl(owner, repo);
  const gitExec = input.gitExec ?? defaultGitExec();
  const dir = await gitTempDirectory("paws-stored-bundle-");
  const repository = path.join(dir, "repo.git");
  const bundle = path.join(dir, "stored.bundle");
  const env = { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const local = (args: string[]) => gitExec(["--git-dir", repository, ...args], { cwd: dir, env });
  try {
    const file = await open(bundle, "wx", 0o600);
    try {
      for await (const bytes of input.bundles.read(receipt)) await file.write(bytes);
    } finally {
      await file.close();
    }
    await gitExec(["init", "--bare", "--template=", repository], { cwd: dir, env });
    await runGitHubGit({
      ...{ operation: "fetch", remoteUrl, cwd: dir, dest: repository },
      objects: [...new Set([receipt.baseSha, ...(await prerequisites(bundle))])],
      token: await acquireOperationToken(github, "push"),
    });
    const heads = (await local(["bundle", "unbundle", bundle])).stdout;
    if (!heads.split("\n").some((line) => line.split(" ")[0] === head))
      throw new Error("Run bundle does not carry its receipt's candidate");
    await local(["update-ref", STORED_BUNDLE, `${head}^{commit}`]);
    if (input.beforePush) {
      const git = async (args: string[]) => (await local(args)).stdout;
      const bases = [receipt.baseSha, ...(await prerequisites(bundle))].map((sha) => `^${sha}`);
      const commits = (await git(["rev-list", head, ...bases])).split("\n").filter(Boolean);
      await input.beforePush({ git, commits });
    }
    if (!hidden) {
      const access = { tokenProvider: input.tokenProvider, remoteUrl, gitExec };
      const push = { worktree: repository, ref: STORED_BUNDLE, expected: input.expected };
      const issue = receipt.itemId;
      await pushBranch({ ...push, ...access, issue, branch: input.ref, owner, repo });
      return result;
    }
    const lease = input.expected ?? "";
    const refspec = `${STORED_BUNDLE}:${input.ref}`;
    const token = await acquireOperationToken(github, "push");
    await runGitHubGit({
      operation: "push",
      remoteUrl,
      token,
      cwd: repository,
      refspec,
      lease,
    }).catch(async (error: unknown) => {
      if (await unchanged()) return;
      throw error;
    });
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The commits a bundle declares it needs (`-<id>` header lines). The runner leaves out main as
 * well as the base, so fetching only the receipt's base can miss one.
 */
async function prerequisites(bundle: string): Promise<string[]> {
  const file = await open(bundle, "r");
  let header = "";
  try {
    for (let at = 0, end = -1; end < 0; at += 65536) {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(65536), 0, 65536, at);
      if (!bytesRead) throw new Error("Run bundle has no header");
      header += buffer.toString("latin1", 0, bytesRead);
      end = header.indexOf("\n\n");
      if (end >= 0) header = header.slice(0, end);
    }
  } finally {
    await file.close();
  }
  return header.split("\n").flatMap((line) => /^-([0-9a-f]{40,64})(?: |$)/.exec(line)?.[1] ?? []);
}
