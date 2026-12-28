import {
  type MemberGitHubIdentity,
  type RepositoryAccess,
  type RepositoryBinding,
} from "../../../../src/plugins/api";
import { type GitExec } from "../git";
import {
  acquireOperationToken,
  addPullRequestLabels,
  adoptRunnerRebase,
  branchContains,
  canPushToRepository,
  cancelSupersededCiRuns,
  classifyCiFailure,
  createAppTokenProvider,
  deleteHiddenRef,
  deleteRemoteBranch,
  failedRunJobs,
  fetchUpstreamMain,
  hasOpenPullOnPrefix,
  leaveGitHubMergeQueue,
  mergeCheckoutDirty,
  mergedPullHeads,
  mintInstallationToken,
  publishPullRequestArtifact,
  pushBranch,
  reactToComment,
  readBranchTip,
  readBranchWork,
  readCollaboratorPermission,
  readCommit,
  readHeadCheckRuns,
  readinessClient,
  readMergeHeads,
  readOpenPullHead,
  readPullCi,
  readPullMerge,
  readPullMergeable,
  readRecentPullFeedback,
  readReviewThreads,
  readSharedFiles,
  rebaseOntoMain,
  remoteMemberCommit,
  removePullRequestLabels,
  rerunFailedCi,
  storeEvidenceFiles,
  type GitHubBinding,
  type GitHubClient,
  type SerialMergeInput,
  type TokenPurpose,
} from "../github";
import type { CodeHost } from "../../../../src/plugins/api";
import { boundGitHubHost } from "./github";

type Bound = "client" | "owner" | "repo" | "remoteUrl" | "tokenProvider" | "gitExec";
type SignIn = "appId" | "installationId" | "privateKeyPem";
type Input<F extends (input: never, ...rest: never[]) => unknown> = Parameters<F>[0] extends infer I
  ? I extends unknown
    ? Omit<I, Bound | SignIn>
    : never
  : never;

type Numbered<T> = Omit<T, "prNumber"> & { number: number };

type Checkout = Pick<
  SerialMergeInput,
  "worktree" | "ref" | "storedCandidate" | "issue" | "commitEnv"
> & { branch: string; fromGitHub: boolean };

type LaneRun = Pick<SerialMergeInput, "isCancelled" | "sleep">;

type WriteGuard = Readonly<{
  current(): Promise<void>;
  check(purpose?: TokenPurpose, merging?: boolean, fresh?: boolean): Promise<void>;
  assertPublishable(pullNumber: number | null): Promise<void>;
  within(signal?: AbortSignal): AbortSignal;
  gitExec: GitExec;
}>;

/* Why: One GitHub repository with its sign-in, so a caller names only what it wants to know or change. */
function repositoryCalls(
  binding: GitHubBinding & { gitExec?: GitExec },
  repository: RepositoryBinding,
  sleep?: (ms: number) => Promise<void>,
) {
  const { client, tokenProvider, appId, installationId, privateKeyPem, gitExec } = binding;
  const { owner, repo, remoteUrl } = repository;
  const at = {
    client,
    owner,
    repo,
    ...(tokenProvider ? { tokenProvider } : { appId, installationId, privateKeyPem }),
  };
  const checkout = { ...at, remoteUrl, ...(gitExec ? { gitExec } : {}) };
  return {
    appId,
    installationId,
    secrets: [privateKeyPem],
    get host(): CodeHost {
      const access: RepositoryAccess = {
        gitAccess: async () => ({ state: "ready", value: { url: remoteUrl, signIn: null } }),
        bot: async () => ({ state: "refused", message: "This Paws has no bot account." }),
      };
      return boundGitHubHost(binding, access, sleep ? { sleep } : {});
    },
    async checkAccess() {
      if (tokenProvider?.mode !== "app" && !installationId) return;
      if (tokenProvider) await tokenProvider.tokenFor("pr");
      else await mintInstallationToken({ ...binding, owner, repo, access: "read" });
    },
    async authorizeMerge() {
      await acquireOperationToken(at, "merge");
    },
    mergeGit({ fromGitHub, ...tree }: Checkout, prNumber: number, run: LaneRun) {
      const lane = { ...checkout, appId, installationId, privateKeyPem, ...tree, prNumber, ...run };
      return {
        dirty: () => mergeCheckoutDirty(lane),
        heads: () => readMergeHeads(lane),
        shared: (heads: { main: string; head: string }, packages: readonly string[]) =>
          readSharedFiles({ ...lane, fromGitHub }, heads, packages),
        rebase: (from?: string) =>
          rebaseOntoMain(from === undefined ? lane : { ...lane, expectedHead: from }),
        adopt: (heads: Parameters<typeof adoptRunnerRebase>[1], signal: AbortSignal) =>
          adoptRunnerRebase(lane, heads, signal),
      };
    },
    failedBeforeRepositoryCode: async (
      head: string,
      runs: readonly number[],
      signal?: AbortSignal,
    ) => classifyCiFailure(await failedRunJobs({ ...at, signal }, head, runs)) === "infrastructure",

    canPush: (input: Input<typeof canPushToRepository> = {}) =>
      canPushToRepository({ ...at, ...input }),
    pushBranch: (input: Input<typeof pushBranch> & { gitExec?: GitExec }) =>
      pushBranch({ ...checkout, ...input }),
    fetchUpstreamMain: (worktree: string) => fetchUpstreamMain({ ...checkout, worktree }),
    branchTip: (input: Input<typeof readBranchTip>) => readBranchTip({ ...at, ...input }),
    branchContains: (input: Input<typeof branchContains>) => branchContains({ ...at, ...input }),
    branchWork: (input: Input<typeof readBranchWork>) => readBranchWork({ ...at, ...input }),
    memberCommit: (
      input: Input<typeof remoteMemberCommit>,
      members: readonly MemberGitHubIdentity[],
    ) => remoteMemberCommit({ ...at, ...input }, members),
    commit: (input: Input<typeof readCommit>) => readCommit({ ...at, ...input }),
    deleteBranch: (input: Input<typeof deleteRemoteBranch>) =>
      deleteRemoteBranch({ ...at, ...input }),
    deleteHiddenRef: (input: Input<typeof deleteHiddenRef>) => deleteHiddenRef({ ...at, ...input }),
    storeEvidenceFiles: (input: Input<typeof storeEvidenceFiles>) =>
      storeEvidenceFiles({ ...at, ...input }),

    openPullOnPrefix: (input: Input<typeof hasOpenPullOnPrefix>) =>
      hasOpenPullOnPrefix({ ...at, ...input }),
    openPullHead: (input: Input<typeof readOpenPullHead>) => readOpenPullHead({ ...at, ...input }),
    mergedPullHeads: (input: Input<typeof mergedPullHeads>) => mergedPullHeads({ ...at, ...input }),
    pullMerge: (input: Input<typeof readPullMerge>) => readPullMerge({ ...at, ...input }),
    pullMergeable: ({ number, ...input }: Numbered<Input<typeof readPullMergeable>>) =>
      readPullMergeable({ ...at, ...input, prNumber: number }),
    leaveMergeQueue: ({ number, ...input }: Numbered<Input<typeof leaveGitHubMergeQueue>>) =>
      leaveGitHubMergeQueue({ ...at, ...input, prNumber: number }),
    reviewThreads: (number: number) => readReviewThreads({ ...at, prNumber: number }),
    recentFeedback: (input: Input<typeof readRecentPullFeedback>) =>
      readRecentPullFeedback({ ...at, ...input }),
    react: (input: Input<typeof reactToComment>) => reactToComment({ ...at, ...input }),
    addLabels: (input: Input<typeof addPullRequestLabels>) =>
      addPullRequestLabels({ ...at, ...input }),
    removeLabels: (input: Input<typeof removePullRequestLabels>) =>
      removePullRequestLabels({ ...at, ...input }),
    publishReport: (input: Input<typeof publishPullRequestArtifact>) =>
      publishPullRequestArtifact({ ...at, ...input }),
    collaboratorPermission: (login: string) => readCollaboratorPermission({ ...at, login }),

    pullCi: ({ number, ...input }: Numbered<Input<typeof readPullCi>>) =>
      readPullCi({ ...at, ...input, prNumber: number }),
    headChecks: (input: Input<typeof readHeadCheckRuns>) => readHeadCheckRuns({ ...at, ...input }),
    rerunFailedCi: (input: Input<typeof rerunFailedCi>) => rerunFailedCi({ ...at, ...input }),
    cancelSupersededCi: (input: Input<typeof cancelSupersededCiRuns>) =>
      cancelSupersededCiRuns({ ...at, ...input }),
  };
}

export type GitHubRepository = ReturnType<typeof repositoryCalls> & {
  guarded(guard: WriteGuard): GitHubRepository;
};

export function gitHubRepository(
  binding: GitHubBinding & { gitExec?: GitExec },
  repository: RepositoryBinding,
  sleep?: (ms: number) => Promise<void>,
): GitHubRepository {
  return Object.assign(repositoryCalls(binding, repository, sleep), {
    guarded: (guard: WriteGuard) =>
      gitHubRepository(guardedGitHub(guard, binding, repository), repository, sleep),
  });
}

export function guardedGitHub(
  guard: WriteGuard,
  github: GitHubBinding,
  repository: RepositoryBinding,
): GitHubBinding & { gitExec: GitExec } {
  const guardedRequest = async (
    request: Parameters<GitHubClient["request"]>[0],
    mutation: boolean,
  ) => {
    if (request.method !== "GET") {
      const merging = mergesPullRequest(request);
      await guard.check(merging ? "merge" : "pr", merging, mutation && !readsGraphQL(request));
    }
    await guard.current();
    const pullText = writesPullText(request);
    if (pullText) await guard.assertPublishable(pullText.number);
    return github.client.request({ ...request, signal: guard.within(request.signal) });
  };
  const client = readinessClient(github.client, (request) => guardedRequest(request, true));
  const provider =
    github.tokenProvider ??
    createAppTokenProvider({
      client: { request: (request) => guardedRequest(request, false) },
      appId: github.appId,
      installationId: github.installationId,
      privateKeyPem: github.privateKeyPem,
      owner: repository.owner,
      repo: repository.repo,
    });
  return {
    ...github,
    client,
    gitExec: guard.gitExec,
    tokenProvider: {
      mode: provider.mode,
      async tokenFor(purpose) {
        await guard.check(purpose);
        await guard.current();
        const token = await provider.tokenFor(purpose);
        await guard.check(purpose, false, true);
        await guard.current();
        return token;
      },
    },
  };
}

function readsGraphQL(request: Parameters<GitHubClient["request"]>[0]): boolean {
  const query = (request.body as { query?: unknown } | undefined)?.query;
  return request.path === "/graphql" && typeof query === "string" && /^\s*query\b/.test(query);
}

function mergesPullRequest(request: Parameters<GitHubClient["request"]>[0]): boolean {
  if (request.method === "PUT") return request.path.endsWith("/merge");
  const query = (request.body as { query?: unknown } | undefined)?.query;
  return (
    request.path === "/graphql" &&
    typeof query === "string" &&
    query.trimStart().startsWith("mutation EnqueuePullRequest")
  );
}

function writesPullText(request: {
  method: string;
  path: string;
}): { number: number | null } | null {
  const path = request.path.split("?")[0] ?? "";
  if (request.method === "POST" && /\/pulls$/.test(path)) return { number: null };
  const edit = /\/pulls\/(\d+)$/.exec(path);
  if (request.method === "PATCH" && edit) return { number: Number(edit[1]) };
  const comment = /\/issues\/(\d+)\/comments$/.exec(path);
  if (request.method === "POST" && comment) return { number: Number(comment[1]) };
  const artifact = /\/pulls\/(\d+)\/artifacts\/[^/]+$/.exec(path);
  if (request.method === "PUT" && artifact) return { number: Number(artifact[1]) };
  if (request.method === "PATCH" && /\/issues\/comments\/\d+$/.test(path)) return { number: null };
  return null;
}
