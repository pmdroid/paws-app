import { GitHubHttpError, githubRateLimitResetAt, type GitHubResponse } from "../host-fault";
import { journal } from "../runtime";
import {
  headContains,
  capCommitMessage,
  denialReason,
  hasMergeQueue,
  latestPerName,
  OWN_CHECK,
  readBranchTip,
  readHeadCheckRuns,
  readPullMergeable,
  readPullReads,
  readPullReview,
  workflowRun,
  type GitHubCheck,
  type PullReads,
} from "../github";
import type {
  Change,
  ChangeState,
  ChangeStateResult,
  HostCall,
  HostCheck,
  Known,
  MergeChange,
  MergeChangeResult,
  OpenThread,
} from "../../../../src/plugins/api";
import { gitHubFailure, knownOr, unknown, type GitHubAccount, type SignedIn } from "./github-api";
import { atBaseTip, readChange, readPull } from "./github-changes";

const RESULTS: ReadonlyMap<string, HostCheck["state"]> = new Map([
  ["SUCCESS", "passed"],
  ["FAILURE", "failed"],
  ["ERROR", "failed"],
  ["STARTUP_FAILURE", "failed"],
  ["CANCELLED", "failed"],
  ["TIMED_OUT", "failed"],
  ["SKIPPED", "skipped"],
  ["NEUTRAL", "skipped"],
]);
const WAITING: ReadonlyMap<string, HostCheck["state"]> = new Map([
  ["IN_PROGRESS", "running"],
  ["QUEUED", "queued"],
  ["REQUESTED", "queued"],
  ["WAITING", "queued"],
  ["PENDING", "queued"],
  ["EXPECTED", "queued"],
]);

export const time = (value: string | null) => {
  const at = Date.parse(value ?? "");
  return Number.isFinite(at) ? at : null;
};

/* Invariant: A result or status that Paws doesn't know is `unknown`. */
export const checkState = (result: string | null, status: string | null): HostCheck["state"] =>
  RESULTS.get(result ?? "") ?? WAITING.get(result ?? status ?? "") ?? "unknown";

function toHostCheck(check: GitHubCheck): HostCheck {
  const { name, result, status, app, thirdParty, url } = check;
  const runId = app === "github-actions" ? workflowRun(check.workflow?.url ?? url) : null;
  return {
    name,
    state: checkState(result, status),
    ...(check.workflow ? { workflowEvent: check.workflow.event } : {}),
    app,
    thirdParty,
    ...(result === "CANCELLED" || result === "TIMED_OUT" ? { cancelled: true as const } : {}),
    url,
    run: runId
      ? { runId, ...(check.actionsJob === null ? {} : { jobId: String(check.actionsJob) }) }
      : null,
    startedAt: time(check.startedAt),
    completedAt: time(check.completedAt),
  };
}

export const hostChecks = (checks: GitHubCheck[]): HostCheck[] =>
  latestPerName(checks, (check) => check).map(toHostCheck);

/* Invariant: A check that waits for the pull request's own run is running, also when a run for a push has passed. */
function pullChecks({ checks, gated }: PullReads): HostCheck[] | null {
  if (!gated) return null;
  const counted = new Map(hostChecks(gated.checks).map((check) => [check.name, check]));
  return hostChecks(checks).map((check) => {
    const { cancelled: _, ...waiting } = check;
    return counted.get(check.name) ?? { ...waiting, state: "running", completedAt: null };
  });
}

/* Why: GitHub takes a required check from any workflow. A workflow that didn't start matters only for a check that no other one reported. */
function missingRuns({ checks, required, gated }: PullReads): string[] | null {
  if (!gated || !required) return null;
  const reported = new Set(gated.checks.map(({ name }) => name));
  return gated.missing.filter((path) =>
    checks.some(
      ({ name, workflow }) =>
        workflow?.path === path && required.includes(name) && !reported.has(name),
    ),
  );
}

function openThreads({ threads }: PullReads, change: Change): OpenThread[] | null {
  const open: OpenThread[] = [];
  for (const { id, isResolved, comments } of threads) {
    if (isResolved) continue;
    if (!id) return null;
    const complete = comments && comments.totalCount <= comments.nodes.length;
    open.push({
      id,
      url: comments?.nodes[0]?.url ?? change.url,
      comments: complete
        ? {
            known: true,
            value: comments.nodes.map(({ author, body }) => ({
              // Why: Only GitHub's other API writes a bot's name with "[bot]".
              author: author && {
                login: author.type === "Bot" ? `${author.login}[bot]` : author.login,
                bot: author.type === "Bot",
              },
              body,
            })),
          }
        : unknown("GitHub didn't show all comments of this thread."),
    });
  }
  return open;
}

export function gitHubState(
  account: GitHubAccount,
  now: () => number,
  sleep?: (ms: number) => Promise<void>,
) {
  const readReview = (
    signIn: () => Promise<SignedIn>,
    { number }: Change["ref"],
    call: HostCall | undefined,
  ) =>
    knownOr(now, call, "the review", async () => {
      const decision = await readPullReview({ ...(await signIn()), prNumber: number });
      return decision === "unreadable" ? null : decision;
    });
  const readState = async (
    repo: SignedIn,
    { change, response }: { change: Change; response: GitHubResponse },
    call: HostCall | undefined,
  ): Promise<ChangeStateResult> => {
    const head = change.head.commit;
    const known = <T>(what: string, read: () => Promise<T | null>) =>
      knownOr(now, call, what, read);
    const pull = { ...repo, prNumber: change.ref.number };
    const [reads, review, mergeable, queue] = await Promise.all([
      known("the checks and review threads", () =>
        readPullReads({ ...pull, head, token: async () => repo.token }),
      ),
      readReview(async () => repo, change.ref, call),
      known("whether it merges", () =>
        readPullMergeable({ ...pull, first: response, ...(sleep ? { sleep } : {}) }),
      ),
      known("the merge queue", () => hasMergeQueue({ ...repo, branch: change.base.branch })),
    ]);
    const seen = mergeable.known ? mergeable.value : null;
    if ((reads.known && reads.value === "moved") || (seen && seen.head !== head)) {
      /* Why: One GitHub API can lag behind the other after a push. Asking again settles which head is true. */
      const latest = (await readChange(repo, change.ref))?.head.commit ?? head;
      return { outcome: "head_moved", head: latest === head && seen ? seen.head : latest };
    }
    const facts = reads.known && reads.value !== "moved" ? reads.value : null;
    const current = facts?.baseCommit
      ? { ...change, base: { ...change.base, commit: facts.baseCommit } }
      : await atBaseTip(repo, change);
    const from = <T>(what: string, read: (facts: PullReads) => T | null): Known<T> => {
      if (!facts) return reads.known ? unknown(`GitHub didn't show ${what}.`) : reads;
      const value = read(facts);
      return value === null ? unknown(`GitHub didn't show ${what}.`) : { known: true, value };
    };
    const required = from("the required checks", (read) => read.required);
    const upToDate = from("the rules", (read) => read.upToDate);
    const missing = from("its workflow runs", (read) => missingRuns(read));
    const noCiYet = facts?.checks.length === 0 || (missing.known && missing.value.length > 0);
    // Why: Only a wait for CI that hasn't started depends on when the commit arrived.
    const pushed = noCiYet || current.draft ? await readHeadCheckRuns({ ...repo, head }) : null;
    const state: ChangeState = {
      change: facts?.draft ? { ...current, draft: true } : current,
      checks: from("which checks count", pullChecks),
      missingRuns: missing,
      baseChecks: from("the checks of the base branch", (read) => hostChecks(read.baseChecks)),
      headPushedAt: pushed?.pushedAt ?? null,
      review,
      merges: !mergeable.known
        ? mergeable
        : mergeable.value.merges === "unknown"
          ? unknown("GitHub is still working out whether it merges.")
          : { known: true, value: mergeable.value.merges },
      behindBase: seen?.behind
        ? { known: true, value: true }
        : await known("whether the branch is behind", async () => {
            return !(await headContains(repo, current.base.commit, head));
          }),
      openThreads: from("the review threads", (read) => openThreads(read, current)),
      rules: !required.known
        ? required
        : !upToDate.known
          ? upToDate
          : !queue.known
            ? queue
            : {
                known: true,
                value: {
                  // Why: GitHub calls a branch "behind" only where the rules want it up to date.
                  upToDate: upToDate.value || seen?.behind === true,
                  queue: queue.value,
                  requiredChecks: required.value,
                },
              },
    };
    return { outcome: "ready", state };
  };

  return {
    async state(
      ref: Change["ref"],
      expectedHead: string,
      call?: HostCall,
    ): Promise<ChangeStateResult> {
      try {
        const repo = await account.signIn(ref.repository, call);
        const pull = await readPull(repo, ref);
        if (!pull) return { outcome: "unknown", message: "GitHub doesn't show this change." };
        const { change } = pull;
        if (change.head.commit !== expectedHead)
          return { outcome: "head_moved", head: change.head.commit };
        if (change.state === "open") return await readState(repo, pull, call);
        const closed = unknown(`The change is ${change.state}.`);
        return {
          outcome: "ready",
          state: {
            change,
            checks: closed,
            missingRuns: closed,
            baseChecks: closed,
            headPushedAt: null,
            review: closed,
            merges: closed,
            behindBase: closed,
            openThreads: closed,
            rules: closed,
          },
        };
      } catch (error) {
        call?.signal?.throwIfAborted();
        return noAnswer(error, now());
      }
    },
    review: (ref: Change["ref"], call?: HostCall): Promise<ChangeState["review"]> =>
      readReview(() => account.signIn(ref.repository, call), ref, call),
    async merge(input: MergeChange, call?: HostCall): Promise<MergeChangeResult> {
      try {
        return await merge(await account.signIn(input.ready.change.repository, call), input);
      } catch (error) {
        call?.signal?.throwIfAborted();
        if (error instanceof GitHubHttpError) journalServerError(input, error);
        const { message } = gitHubFailure(error, now());
        // Invariant: Only a rate limit proves that GitHub didn't merge. A 503 can name a time to retry too.
        const retryAt = githubRateLimitResetAt(error, now());
        return { outcome: "unknown", message, ...(retryAt === null ? {} : { retryAt }) };
      }
    },
  };
}

function noAnswer(error: unknown, now: number) {
  const failed = gitHubFailure(error, now);
  const retryAt = failed.state === "unavailable" ? failed.retryAt : undefined;
  return {
    outcome: "unknown",
    message: failed.message,
    ...(retryAt === undefined ? {} : { retryAt }),
  } as const;
}

function journalServerError(
  { ready: { change }, title, message }: MergeChange,
  { status, requestId, body }: GitHubResponse,
): void {
  if (status < 500) return;
  const said = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
  journal(
    `merge.squash ${change.repository}#${change.number}: GitHub HTTP ${status}, request id ${requestId ?? "none"}, commit_title ${title.length} chars, commit_message ${message.length} chars, body ${said.slice(0, 500)}`,
  );
}

async function merge(
  repo: SignedIn,
  { ready, title, message }: MergeChange,
): Promise<MergeChangeResult> {
  const change = await readChange(repo, ready.change);
  if (change?.state !== "open")
    return { outcome: "refused", why: "other", message: "The change isn't open." };
  if (change.head.commit !== ready.head) return { outcome: "head_moved", head: change.head.commit };
  const { branch } = change.base;
  const tip = await readBranchTip({ ...repo, branch });
  if (tip === null) return { outcome: "unknown", message: `GitHub doesn't show ${branch}.` };
  if (tip !== ready.base) return { outcome: "base_moved", base: tip };
  const response = await repo.send("PUT", `/pulls/${ready.change.number}/merge`, {
    merge_method: "squash",
    sha: ready.head,
    commit_title: title,
    commit_message: capCommitMessage(message),
  });
  const body = response.body as { merged?: unknown; sha?: unknown } | null;
  if (response.status === 200 && body?.merged === true && typeof body.sha === "string")
    return { outcome: "merged", commit: body.sha };
  journalServerError({ ready, title, message }, response);
  return refusal(repo, response, { ready, title, message }, branch);
}

/* Why: GitHub tells only in its text which rule refused a merge. */
const QUEUE_ONLY = /must be made through (?:a|the) merge queue/i;
const CHECK_PENDING = /required status check "([^"]*)" is (?:queued|in progress|expected)/gi;
const WAITS: ReadonlySet<HostCheck["state"]> = new Set(["queued", "running", "unknown"]);

/* Why: GitHub names a check without its App, so only the counted checks tell whether "Paws" is another App's check. */
async function waitsForCheck(
  repo: SignedIn,
  { change, head }: MergeChange["ready"],
  message: string,
): Promise<boolean> {
  const names = [...message.matchAll(CHECK_PENDING)].map(([, name]) => name);
  if (names.some((name) => name !== OWN_CHECK)) return true;
  if (names.length === 0) return false;
  const reads = await readPullReads({
    ...repo,
    prNumber: change.number,
    head,
    token: async () => repo.token,
  });
  if (!reads || reads === "moved" || !reads.ownNameRules) return true;
  const named = reads.checks.filter(({ name }) => name === OWN_CHECK);
  return reads.ownNameRules.some(({ appId }) => {
    const [other] = hostChecks(named.filter((check) => appId === null || check.appId === appId));
    return !other || WAITS.has(other.state);
  });
}

async function refusal(
  repo: SignedIn,
  { status, body }: GitHubResponse,
  { ready }: MergeChange,
  base: string,
): Promise<MergeChangeResult> {
  const message = denialReason(body) ?? `GitHub answered ${status}.`;
  const refused = async (
    why: Extract<MergeChangeResult, { outcome: "refused" }>["why"],
  ): Promise<MergeChangeResult> => ({
    outcome: "refused",
    why,
    ...((await waitsForCheck(repo, ready, message)) ? { checkPending: true } : {}),
    message,
  });
  if (status === 409) {
    const head = (await readChange(repo, ready.change))?.head.commit;
    return head && head !== ready.head
      ? { outcome: "head_moved", head }
      : { outcome: "unknown", message };
  }
  if (status < 400 || status === 408 || status >= 500) return { outcome: "unknown", message };
  if (QUEUE_ONLY.test(message)) return refused("queue_required");
  if (status === 401 || status === 403) return refused("not_allowed");
  if (status !== 405) return refused("other");
  if (/merge conflict/i.test(message)) return { outcome: "conflict" };
  if (/base branch was modified/i.test(message)) {
    const tip = await readBranchTip({ ...repo, branch: base });
    return tip ? { outcome: "base_moved", base: tip } : { outcome: "unknown", message };
  }
  if (/merge queue/i.test(message)) return refused("queue_required");
  const pull = await readPullMergeable({ ...repo, prNumber: ready.change.number, reads: 1 });
  if (pull?.behind) return refused("behind");
  return refused(/required status check/i.test(message) ? "checks" : "other");
}
