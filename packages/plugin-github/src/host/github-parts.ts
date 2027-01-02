import { z } from "zod";
import {
  addPullRequestLabels,
  attachmentProblem,
  checkReportProblem,
  checkReportSignInProblem,
  enqueuePullRequest,
  leaveGitHubMergeQueue,
  parseCodeowners,
  pathOwners,
  readCodeowners,
  readCollaboratorAccess,
  readMergedPullsSince,
  readMergeQueueEntry,
  readReviewThreads,
  resolveReviewThread,
  splitRepository,
  updateBranchOnGitHub,
  uploadPullRequestArtifactAttachment,
  writeCheckReport,
} from "../github";
import type {
  ChangeRef,
  CodeHost,
  HostCall,
  HostThread,
  QueueEntry,
  QueueRefused,
  UpdateBranch,
  UpdateBranchResult,
} from "../../../../src/plugins/api";
import {
  answered,
  gitHubFailure,
  knownOr,
  parsed,
  Refusal,
  type GitHubAccount,
  type SignedIn,
} from "./github-api";
import { commentSchema, readChange, toComment } from "./github-changes";

const LABELS_AT_ONCE = 10;

type Parts = Required<
  Pick<
    CodeHost,
    | "mergeQueue"
    | "updateBranch"
    | "threads"
    | "setLabels"
    | "requestReviewers"
    | "codeOwners"
    | "memberAccess"
    | "mergedSince"
    | "attach"
    | "checkReport"
  >
>;

function toEntry(entry: Awaited<ReturnType<typeof readMergeQueueEntry>>): QueueEntry | null {
  if (!entry) return null;
  if (entry.kind === "merged") return entry.sha ? { state: "merged", commit: entry.sha } : null;
  if (entry.kind === "closed") return { state: "closed" };
  if (entry.kind === "queued") return { state: "queued", position: entry.position };
  if (!entry.lastRemoval) return { state: "not_queued" };
  const { cause, reason } = entry.lastRemoval;
  return { state: "removed", cause, reason };
}

/* Why: GitHub tells only in its text whether a refused change misses a review. */
const NEEDS_REVIEW =
  /\b(?:code owners? review|approving reviews?|reviews? (?:is |are )?required|changes (?:were |are )?requested)\b/i;

function queueRefused(message: string, text: string): QueueRefused {
  const said = text.replace(/^pull request\s+/i, "").trim();
  return { state: "refused", why: NEEDS_REVIEW.test(said) ? "review" : "other", message, said };
}

/* Why: Only GitHub's REST API says when somebody wrote a comment, and only the other one knows threads. */
async function listThreads(repo: SignedIn, { number }: ChangeRef): Promise<HostThread[]> {
  const threads = await readReviewThreads({ ...repo, prNumber: number, includeResolved: true });
  if (!threads.length) return [];
  const comments = new Map(
    (await repo.pages(`/pulls/${number}/comments`, commentSchema)).map((each) => [each.id, each]),
  );
  return threads.map(({ id, path, line, resolved, outdated, comments: written }) => {
    if (!id || path === null) throw new Error("GitHub showed a thread without its ID or file.");
    return {
      id,
      path,
      line,
      resolved: resolved === true,
      outdated,
      comments: written.map(({ databaseId }) => {
        const comment = comments.get(databaseId ?? 0);
        if (!comment) throw new Error("GitHub left out a comment of a thread.");
        return { ...toComment(comment, "inline"), thread: { id, path, line } };
      }),
    };
  });
}

async function updateBranch(
  account: GitHubAccount,
  { change: ref, expectedHead, base }: UpdateBranch,
  sleep: ((ms: number) => Promise<void>) | undefined,
  call: HostCall = {},
): Promise<UpdateBranchResult> {
  const change = await readChange(await account.signIn(ref.repository, call), ref);
  if (change?.state !== "open")
    return { outcome: "refused", message: "The change isn't open.", movedTo: null };
  if (change.head.commit !== expectedHead)
    return { outcome: "head_moved", head: change.head.commit };
  const repository = splitRepository(ref.repository);
  const updated = await updateBranchOnGitHub(
    {
      ...(await account.app()),
      ...repository,
      tokenProvider: await account.provider(repository),
      prNumber: ref.number,
      branch: change.head.branch,
      baseBranch: change.base.branch,
      // Why: Paws compares the patches on GitHub, so this needs no checkout and names no issue.
      storedCandidate: true,
      worktree: "",
      issue: "",
      ...(sleep ? { sleep } : {}),
    },
    { head: expectedHead, base },
    call.signal ?? AbortSignal.timeout(120_000),
  );
  if ("refused" in updated) {
    if (updated.at) return { outcome: "head_moved", head: updated.at };
    if (updated.unsure) return { outcome: "unknown", message: updated.refused };
    return { outcome: "refused", message: updated.refused, movedTo: updated.moved ?? null };
  }
  if (updated.rebased) return { outcome: "updated", head: updated.head };
  return updated.result.merged || updated.result.outcome !== "conflict"
    ? { outcome: "unknown", message: "GitHub gave no clear answer." }
    : { outcome: "conflict" };
}

export function gitHubParts(
  account: GitHubAccount,
  now: () => number,
  sleep?: (ms: number) => Promise<void>,
): Parts {
  const on = <T>(
    { repository }: Pick<ChangeRef, "repository">,
    call: HostCall | undefined,
    read: (repo: SignedIn) => Promise<T>,
  ) => answered(now, call, async () => read(await account.signIn(repository, call)));
  const queue = <T>(
    ref: ChangeRef,
    call: HostCall | undefined,
    act: (pull: SignedIn & { prNumber: number }) => Promise<T | null>,
  ) =>
    knownOr(now, call, "the merge queue", async () =>
      act({ ...(await account.signIn(ref.repository, call)), prNumber: ref.number }),
    );
  return {
    mergeQueue: {
      read: (ref, call) =>
        queue(ref, call, async (pull) => toEntry(await readMergeQueueEntry(pull))),
      enter: ({ change, head }, call) =>
        queue<QueueEntry | QueueRefused>(change, call, async (pull) => {
          const entry = await readMergeQueueEntry(pull);
          if ((entry?.kind === "queued" || entry?.kind === "not_queued") && entry.head !== head)
            throw new Error("The change has another commit now.");
          if (entry?.kind !== "not_queued") return toEntry(entry);
          // Why: The queue tests this head on the newest base itself, so an older base is no reason to refuse.
          const entered = await enqueuePullRequest({
            ...pull,
            pullRequestId: entry.pullRequestId,
            head,
          });
          if (!entered.ok && entered.refused !== undefined)
            return queueRefused(entered.message, entered.refused);
          if (!entered.ok) throw new Error(entered.message);
          return { state: "queued", position: entered.position };
        }),
      leave: (ref, call) =>
        queue(ref, call, async (pull) => {
          await leaveGitHubMergeQueue(pull);
          return toEntry(await readMergeQueueEntry(pull));
        }),
    },
    async updateBranch(input, call) {
      try {
        return await updateBranch(account, input, sleep, call);
      } catch (error) {
        call?.signal?.throwIfAborted();
        return { outcome: "unknown", message: gitHubFailure(error, now()).message };
      }
    },
    threads: {
      list: (ref, call) =>
        knownOr(now, call, "the review threads", async () =>
          listThreads(await account.signIn(ref.repository, call), ref),
        ),
      reply: (ref, thread, body, call) =>
        on(ref, call, async (repo) => {
          const found = (await listThreads(repo, ref)).find(({ id }) => id === thread);
          const first = found?.comments[0];
          if (!found || !first) throw new Refusal("This change has no such thread.");
          const path = `/pulls/${ref.number}/comments/${first.id}/replies`;
          const reply = parsed(await repo.send("POST", path, { body }), commentSchema, "the reply");
          const { id, line } = found;
          return { ...toComment(reply, "inline"), thread: { id, path: found.path, line } };
        }),
      resolve: (ref, thread, call) =>
        on(ref, call, async (repo) => {
          await resolveReviewThread({ ...repo, threadId: thread });
          return null;
        }),
    },
    // Why: Adds them and takes none away, because a person may have set the others.
    setLabels: (ref, labels, call) =>
      on(ref, call, async (repo) => {
        const missing: string[] = [];
        for (let at = 0; at < labels.length; at += LABELS_AT_ONCE) {
          const some = labels.slice(at, at + LABELS_AT_ONCE);
          const added = await addPullRequestLabels({ ...repo, number: ref.number, labels: some });
          missing.push(...added.missing);
        }
        if (missing.length)
          throw new Refusal(`${ref.repository} has no label ${missing.join(", ")}.`);
        return null;
      }),
    requestReviewers: (ref, logins, call) =>
      on(ref, call, async (repo) => {
        if (!logins.length) return null;
        const path = `/pulls/${ref.number}/requested_reviewers`;
        parsed(await repo.send("POST", path, { reviewers: logins }), z.unknown(), path);
        return null;
      }),
    codeOwners: (repository, commit, paths, call) =>
      on({ repository }, call, async (repo) => {
        const text = await readCodeowners({ ...repo, head: commit });
        if (text === null) return [];
        let rules;
        try {
          rules = parseCodeowners(text);
        } catch (error) {
          throw new Refusal(error instanceof Error ? error.message : String(error));
        }
        const owners = paths.flatMap((path) => pathOwners(rules, path));
        return [...new Set(owners.map((owner) => owner.replace(/^@/, "")))];
      }),
    memberAccess: (repository, login, call) =>
      knownOr(now, call, `the access of ${login}`, async () => {
        const access = await readCollaboratorAccess({
          ...(await account.signIn(repository, call)),
          login,
        });
        return access === "unknown" ? null : access;
      }),
    mergedSince: (repository, since, call) =>
      knownOr(now, call, "all merged changes", async () => {
        const repo = await account.signIn(repository, call);
        const { pulls, complete } = await readMergedPullsSince({ ...repo, since: new Date(since) });
        if (!complete) return null;
        return pulls.map(({ number, title, url, mergedAt }) => ({
          change: { repository, number },
          title,
          url,
          mergedAt: Date.parse(mergedAt),
        }));
      }),
    attach: (ref, file, call) =>
      on(ref, call, async (repo) => {
        const problem = attachmentProblem(file.name, file.contentType, file.bytes.byteLength);
        if (problem) return { outcome: "unsupported", message: problem };
        const { id } = await repo.get("", z.object({ id: z.number() }));
        return uploadPullRequestArtifactAttachment({
          ...repo,
          ...file,
          repositoryId: id,
          number: ref.number,
        });
      }),
    checkReport: (repository, report, call) =>
      answered(now, call, async () => {
        const problem = checkReportProblem(report);
        if (problem) throw new Refusal(problem);
        const at = splitRepository(repository);
        // Invariant: Gets in line before the sign-in, or a faster token would let a newer report go first.
        return writeCheckReport(at, report, call?.signal, async (signal) => {
          // Security: The app's own sign-in, also when a member's token opened the pull request.
          const signedIn = await account
            .signIn(repository, { signal }, "check_report")
            .catch((error: unknown) => {
              const reason = checkReportSignInProblem(error, at);
              throw reason ? new Refusal(reason) : error;
            });
          if (!signedIn.appId)
            throw new Refusal("Paws doesn't know which GitHub App it signs in with.");
          return signedIn;
        });
      }),
  };
}
