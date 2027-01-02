import { open, rm } from "node:fs/promises";
import path from "node:path";
import {
  isTransient,
  rejectedAttribution,
  retryAfterMs,
  type GitAccess,
  type RepositoryAccess,
  type RepositoryId,
} from "../core";
import {
  BranchMovedError,
  defaultGitExec,
  gitTempDirectory,
  isPushOutage,
  PUBLICATION_STAGING_FAILURE,
  readyValue,
  remoteRefSha,
  RepositoryRefusedError,
  RepositoryUnavailableError,
  runGitHubGit,
} from "../git";
import { journalCaught } from "../journal";
import { RunFileStorageError } from "../run-files";
import type { PublicationRefusalReason, RunPublication } from "../runner-protocol";
import { RunBundleCorruptError, type RunBundleReceipt, type RunBundles } from "./store";

export type PublishBundlePayload = Readonly<{ receiptId: string }>;

const STORED_BUNDLE = "refs/paws/stored-bundle";
const HIDDEN_REF = /^refs\/paws\/[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/* Why: `tip` is where the branch is now, and `main` fetches the host's main. The commits of both
 * are there to compare with.
 */
export type UnpackedCandidate = Readonly<{
  git: (args: string[]) => Promise<string>;
  directory: string;
  tip: string | null;
  main: () => Promise<string | null>;
}>;

// Invariant: Throws when Paws may not push the unpacked commits.
export type PublicationCheck = (candidate: UnpackedCandidate) => Promise<void>;

// Invariant: Where the branch may be right before the push. Anywhere else, it has moved.
export type AllowedPositions = Readonly<{ absent: boolean; heads: readonly string[] }>;

export type StoredBundlePublication = Readonly<{
  bundles: Pick<RunBundles, "read">;
  access: RepositoryAccess;
  repository: RepositoryId;
  ref: string;
  allowed: AllowedPositions;
  beforePush: PublicationCheck;
  keep?: KeepCommits;
}>;

/* Why: A repository without a host has nowhere to push to, so its checked commits end in Paws' own
 * copy. An answer is the reason why the copy didn't take them.
 */
export type KeepCommits = (
  commits: Readonly<{
    directory: string;
    source: string;
    ref: string;
    head: string;
    expected: string | null;
  }>,
) => Promise<Readonly<{ reason: PublicationRefusalReason; message: string }> | null>;

export class PublicationRefusedError extends Error {
  override readonly name = "PublicationRefusedError";
  constructor(
    readonly reason: PublicationRefusalReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const PUSH_RETRY_MS = [0, 60_000, 120_000, 240_000, 480_000];
const OUTAGE_RETRY_MS = 60_000;
const PERMANENT_REJECTION =
  /\[remote rejected\]|protected branch|\bGH0\d\d\b|Permission to \S+ denied|Repository not found|pre-receive hook declined/i;

type PublicationAnswer = Exclude<RunPublication, { state: "waiting" | "published" }>;
/* Why: `counted` tries end in a refusal. A host or a storage without an answer costs none, so the
 * commits wait for it as long as it takes.
 */
export type PublicationRetry = { retryMs: number; counted: boolean };

export function answerForFailure(
  error: unknown,
  attempt: number,
): PublicationAnswer | PublicationRetry {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 4096);
  const refused = (reason: PublicationRefusalReason, cause?: unknown): PublicationAnswer => ({
    ...{ state: "refused", reason, message: message || "The push failed." },
    ...rejectedAttribution(cause),
  });
  if (error instanceof BranchMovedError) return { state: "moved", head: error.tip };
  if (error instanceof PublicationRefusedError) return refused(error.reason, error.cause);
  if (error instanceof RunBundleCorruptError) return refused("damaged_bundle");
  if (error instanceof RepositoryRefusedError) return refused("host_refused");
  if (
    error instanceof RepositoryUnavailableError ||
    error instanceof RunFileStorageError ||
    isPushOutage(message) ||
    isTransient(error)
  )
    return { retryMs: Math.max(OUTAGE_RETRY_MS, retryAfterMs(error) ?? 0), counted: false };
  const retryMs = PUSH_RETRY_MS[attempt - 1];
  const permanent =
    message.includes(PUBLICATION_STAGING_FAILURE) || PERMANENT_REJECTION.test(message);
  return permanent || retryMs === undefined ? refused("host_refused") : { retryMs, counted: true };
}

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
    const fetch = (remote: GitRemote, objects: string[]) =>
      runGitHubGit({ operation: "fetch", ...remote, cwd: dir, dest: repository, objects });
    const bases = [...new Set([receipt.baseSha, ...(await prerequisites(bundle))])];
    await fetch(source, bases).catch((error: unknown) => {
      if (!(error instanceof Error) || !/\bnot our ref\b/.test(error.message)) throw error;
      const message = "The commits build on history that the repository does not have";
      throw new PublicationRefusedError("unrelated_history", message, { cause: error });
    });
    await unpack(local, bundle, head, bases);
    if (tip !== null) await fetch(source, [tip]);
    // Why: The first token can expire while a large bundle is unpacked.
    const target = gitRemote(await signIn());
    await input.beforePush({
      git: async (args) => (await local(args)).stdout,
      directory: repository,
      tip,
      async main() {
        const { remoteUrl: url, ...credential } = target;
        const from = { url, cwd: dir, tokenInFile: true, ...credential };
        const sha = await remoteRefSha({ ...from, ref: "refs/heads/main" });
        if (sha !== null) await fetch(target, [sha]);
        return sha;
      },
    });
    const { keep } = input;
    const refspec = `${STORED_BUNDLE}:${ref}`;
    const push = { operation: "push", cwd: repository, refspec, lease: tip ?? "" } as const;
    const handOver = async () => {
      if (!keep) return void (await runGitHubGit({ ...push, ...target }));
      const commits = { directory: repository, source: STORED_BUNDLE, ref, head, expected: tip };
      const refusal = await keep(commits);
      if (refusal) throw new PublicationRefusedError(refusal.reason, refusal.message);
    };
    await handOver().catch(async (error: unknown) => {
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

async function unpack(
  local: (args: string[]) => Promise<{ stdout: string }>,
  bundle: string,
  head: string,
  bases: readonly string[],
): Promise<void> {
  const complete = ["rev-list", "--objects", "--quiet", head, "--not", ...bases];
  try {
    const tips = (await local(["bundle", "unbundle", bundle])).stdout.split("\n").filter(Boolean);
    if (tips.length !== 1 || tips[0]!.split(" ")[0] !== head)
      throw new RunBundleCorruptError("Run bundle does not carry its receipt's candidate alone");
    await local(["update-ref", STORED_BUNDLE, `${head}^{commit}`]);
    await local(complete);
  } catch (error) {
    if (error instanceof RunBundleCorruptError || isTransient(error)) throw error;
    throw new RunBundleCorruptError("Run bundle does not unpack", { cause: error });
  }
}

async function prerequisites(bundle: string): Promise<string[]> {
  const file = await open(bundle, "r");
  let header = "";
  try {
    for (let at = 0, end = -1; end < 0; at += 65536) {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(65536), 0, 65536, at);
      if (!bytesRead) throw new RunBundleCorruptError("Run bundle has no header");
      header += buffer.toString("latin1", 0, bytesRead);
      end = header.indexOf("\n\n");
      if (end >= 0) header = header.slice(0, end);
    }
  } finally {
    await file.close();
  }
  return header.split("\n").flatMap((line) => /^-([0-9a-f]{40,64})(?: |$)/.exec(line)?.[1] ?? []);
}
