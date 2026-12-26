import { open, rm } from "node:fs/promises";
import path from "node:path";
import type { GitAccess, RepositoryAccess, RepositoryId } from "../core";
import {
  BranchMovedError,
  defaultGitExec,
  gitTempDirectory,
  readyValue,
  remoteRefSha,
  runGitHubGit,
} from "../git";
import { journalCaught } from "../journal";
import { RunBundleCorruptError, type RunBundleReceipt, type RunBundles } from "./store";

const STORED_BUNDLE = "refs/paws/stored-bundle";
const HIDDEN_REF = /^refs\/paws\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;

// Invariant: Throws when Paws may not push the unpacked commits.
export type PublicationCheck = (
  candidate: Readonly<{ git: (args: string[]) => Promise<string> }>,
) => Promise<void>;

// Invariant: Where the branch may be right before the push. Anywhere else, it has moved.
export type AllowedPositions = Readonly<{ absent: boolean; heads: readonly string[] }>;

export type StoredBundlePublication = Readonly<{
  bundles: Pick<RunBundles, "read">;
  access: RepositoryAccess;
  repository: RepositoryId;
  ref: string;
  allowed: AllowedPositions;
  beforePush: PublicationCheck;
}>;

export async function publishStoredBundle(
  receipt: RunBundleReceipt,
  input: StoredBundlePublication,
): Promise<{ ref: string; head: string }> {
  const hidden = input.ref.startsWith("refs/");
  if (hidden && (!HIDDEN_REF.test(input.ref) || input.ref.includes("..")))
    throw new Error("Only a branch or a hidden Paws ref can take a stored bundle");
  if (receipt.repository !== input.repository)
    throw new Error("Run bundle belongs to another repository");
  const ref = hidden ? input.ref : `refs/heads/${input.ref}`;
  const head = receipt.candidateSha;
  const published = { ref: input.ref, head };
  const signIn = async () => readyValue(await input.access.gitAccess(input.repository, "write"));
  const dir = await gitTempDirectory("paws-stored-bundle-");
  const repository = path.join(dir, "repo.git");
  const bundle = path.join(dir, "stored.bundle");
  const gitExec = defaultGitExec();
  const env = { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
  const local = (args: string[]) => gitExec(["--git-dir", repository, ...args], { cwd: dir, env });
  const allowedTip = async (remote: GitRemote) => {
    const { remoteUrl: url, ...credential } = remote;
    const tip = await remoteRefSha({ url, ref, cwd: dir, tokenInFile: true, ...credential });
    const allowed = tip === null ? input.allowed.absent : input.allowed.heads.includes(tip);
    if (tip !== head && !allowed) throw new BranchMovedError(input.ref, tip);
    return tip;
  };
  try {
    const source = gitRemote(await signIn());
    const tip = await allowedTip(source);
    if (tip === head) return published;
    const file = await open(bundle, "wx", 0o600);
    try {
      for await (const bytes of input.bundles.read(receipt)) await file.write(bytes);
    } finally {
      await file.close();
    }
    await gitExec(["init", "--bare", "--template=", repository], { cwd: dir, env });
    const objects = [...new Set([receipt.baseSha, ...(await prerequisites(bundle))])];
    await runGitHubGit({ operation: "fetch", ...source, cwd: dir, dest: repository, objects });
    const heads = (await local(["bundle", "unbundle", bundle])).stdout;
    if (!heads.split("\n").some((line) => line.split(" ")[0] === head))
      throw new RunBundleCorruptError("Run bundle does not carry its receipt's candidate");
    await local(["update-ref", STORED_BUNDLE, `${head}^{commit}`]);
    // Why: The first token can expire while a large bundle is unpacked.
    const target = gitRemote(await signIn());
    await input.beforePush({ git: async (args) => (await local(args)).stdout });
    const refspec = `${STORED_BUNDLE}:${ref}`;
    const push = { operation: "push", cwd: repository, refspec, lease: tip ?? "" } as const;
    await runGitHubGit({ ...push, ...target }).catch(async (error: unknown) => {
      const after = await allowedTip(target).catch((unread: unknown) => {
        if (unread instanceof BranchMovedError) throw unread;
        journalCaught(unread, "publish.publishStoredBundle", receipt.itemId, "the push failed too");
        return null;
      });
      if (after !== head) throw error;
    });
    return published;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type GitRemote = { remoteUrl: string; token: string | null; username?: string };

function gitRemote({ url, signIn }: GitAccess): GitRemote {
  if (signIn === null) return { remoteUrl: url, token: null };
  return { remoteUrl: url, token: signIn.token, username: signIn.username };
}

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
