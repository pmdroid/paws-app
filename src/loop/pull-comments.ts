import type { CodeHostDelivery, FeedbackBatch, HostFeedback, HostFeedbackActor } from "../plugins";
import {
  emitJobReady,
  openItemIdForPullSteps,
  fixRoundsSteps,
  getItemPullRequestSteps,
  getWorkItemSteps,
  itemWorkspaceGitHubMembersSteps,
  pendingChangeRequestsSteps,
  pendingPullCiFailuresSteps,
  pendingPullCommentsSteps,
  rebaseReturnedForSteps,
  recordPullCommentSteps,
  recordRebaseReturnSteps,
  recordReviewRepliesSteps,
  restartSteps,
  settlePullCiFailuresSteps,
  settlePullCommentsSteps,
  type PullCommentRecord,
  type PullFeedbackWait,
  type Q,
  type Steps,
  type WorkItemRecord,
  type Db,
} from "../db";
import { journal, journalCaught } from "../journal";
import { resolveRepositoryMergeSettings, type RepositoryConfigReader } from "../repository-config";
import { REBASE_CONFLICT_INSTRUCTION, rebaseBudgetForSteps } from "../merge";
import { feedbackSeenSteps } from "./feedback-seen";
import { feedbackNoticeSteps, seenReactionSteps } from "./fix-round-notice";
import {
  recordDroppedFeedbackSteps,
  type DroppedAuthor,
  type DroppedFeedback,
} from "./untrusted-feedback";
import { askSteps } from "./operations";
import {
  authors,
  deliverFeedbackSteps,
  feedbackFix,
  feedbackHandoff,
  hasFeedback,
  pendingFeedbackSteps,
  settleCoveredSteps,
  who,
} from "./pending-feedback";
import {
  currentPullCiSteps,
  pullCiHead,
  pullCiAskedSteps,
  pullCiHandoff,
  pullCiQuestionSteps,
} from "./pull-ci";
import { REVIEW_REPLY_MARKER, replyTargets } from "./review-replies";
import { holdForReviewChecks } from "./review-checks";
import { REVIEW_FIX_INSTRUCTION } from "./review-instructions";
import { knownThreads, THREADS_NOT_AVAILABLE, type OpenThreads } from "./review-threads";
import {
  clip,
  itemForBranchSteps,
  threadLines,
  type PullReviewCapabilities,
  type PullReviewStep,
} from "./pull-reviews";

const ENDED = new Set(["cancelled", "merged", "completed", "failed", "manual"]);
const DIGEST_CHARS = 12_000;

export const COMMENT_FIX_INSTRUCTION = `A comment can be a question, a note or a status line rather than a request; change nothing for those and answer them in the reply list. ${REVIEW_FIX_INSTRUCTION}`;

export const SUGGESTED_FINDINGS_INSTRUCTION =
  "These review findings didn't block. For each one, decide whether to fix it in this pull request. Fix it if it's a real bug in code you changed and the fix is small and safe. Otherwise leave it and say why in one sentence.";

export const SUGGESTION_TURN_HANDOFF =
  "Closeout accepted this head. Its review reported findings below the blocking level; this turn is for them.";

export function suggestedFindingsSection(
  findings: readonly {
    id: string;
    severity: string;
    location: string;
    explanation: string;
    reviewId: string;
  }[],
): string {
  if (findings.length === 0) return "";
  return [
    "Suggested review findings:",
    ...findings.map(
      (finding) =>
        `${finding.id}. ${finding.severity} ${finding.location} (${finding.reviewId}): ${clip(finding.explanation.replace(/\s+/g, " ").trim(), 600)}`,
    ),
    "",
    SUGGESTED_FINDINGS_INSTRUCTION,
    "Paws records your decision, not GitHub. End your final message with a `Finding decisions` section that has one line for every finding above, in this form:",
    `${findings[0]!.id} fixed: what you changed`,
    `${findings[0]!.id} declined: why you left it, in one sentence`,
  ].join("\n");
}

export type RepositoryPermission = "write" | "read" | "unknown";

export type PullCommentFilter = {
  appId(repository: string): Promise<string | null>;
  appLogin(repository: string): string | null;
  ignoredComments(repository: string): IgnoredPullComments | Promise<IgnoredPullComments>;
  repositoryPermission?(repository: string, login: string): Promise<RepositoryPermission>;
  commentWait?(repository: string): Promise<PullFeedbackWait>;
};

type IgnoredPullComments = {
  bots: readonly string[];
  markers: readonly string[];
  reviewApps?: readonly string[];
};

export function repositoryCommentFilter(
  read: RepositoryConfigReader,
): PullCommentFilter["ignoredComments"] {
  return async (repository) => {
    const file = await read(repository).catch((error: unknown) => {
      journalCaught(error, "pull-comments.repositoryCommentFilter", null);
      return undefined;
    });
    const merge = resolveRepositoryMergeSettings(file);
    return {
      bots: merge.ignoreCommentBots.map((login) => login.toLowerCase()),
      markers: merge.ignoreCommentMarkers,
      reviewApps: merge.reviewApps,
    };
  };
}

const NO_FILTER: PullCommentFilter = {
  appId: async () => null,
  appLogin: () => null,
  ignoredComments: () => ({ bots: [], markers: [] }),
};

export type FeedbackTrust = {
  bots: readonly string[];
  markers: readonly string[];
  reviewApps: readonly string[];
  permissions: ReadonlyMap<number, RepositoryPermission>;
};

export const UNTRUSTED: FeedbackTrust = {
  bots: [],
  markers: [],
  reviewApps: [],
  permissions: new Map(),
};

export async function prepareFeedbackTrust(
  name: string,
  users: readonly HostFeedbackActor[],
  filter: PullCommentFilter,
  members: () => Promise<readonly { id: number }[]>,
): Promise<FeedbackTrust> {
  const ignored = await filter.ignoredComments(name);
  const bots = ignored.bots.map((bot) => bot.toLowerCase());
  const permissions = new Map<number, RepositoryPermission>();
  const people = users.filter(
    (user) => !user.bot && !bots.includes(String(user.login).toLowerCase()),
  );
  const linked = people.length > 0 ? new Set((await members()).map(({ id }) => id)) : new Set();
  for (const { id, login } of people)
    if (
      typeof id === "number" &&
      typeof login === "string" &&
      linked.has(id) &&
      !permissions.has(id)
    )
      permissions.set(id, (await filter.repositoryPermission?.(name, login)) ?? "unknown");
  return {
    bots,
    markers: ignored.markers,
    reviewApps: (ignored.reviewApps ?? []).map((app) => app.toLowerCase()),
    permissions,
  };
}

export function trustedFeedbackAuthor(
  value: HostFeedbackActor,
  trust: FeedbackTrust,
  linked: readonly { id: number }[],
  at: { itemId: string; pullNumber: number },
): boolean {
  const author = feedbackAuthor(value, trust, linked);
  if (author === null) return true;
  if (author.ignoredBot) return false;
  journal(
    `item ${at.itemId} pull request #${at.pullNumber} dropped feedback from untrusted ${author.bot ? "bot" : "author"} ${author.login ?? "unknown"} (GitHub id ${author.id ?? "unknown"}, linked ${author.linked}, permission ${author.permission ?? "none"})`,
  );
  return false;
}

function feedbackAuthor(
  value: HostFeedbackActor,
  trust: FeedbackTrust,
  linked: readonly { id: number }[],
): DroppedAuthor | null {
  const { login, id, bot } = value;
  const slug = (login ?? "").toLowerCase().replace(/\[bot\]$/, "");
  const ignoredBot = bot && trust.bots.some((ignored) => ignored.replace(/\[bot\]$/, "") === slug);
  const isLinked = id !== null && linked.some((member) => member.id === id);
  const permission = id === null ? null : (trust.permissions.get(id) ?? null);
  if (
    login &&
    !ignoredBot &&
    (bot ? trust.reviewApps.includes(slug) : isLinked && permission === "write")
  )
    return null;
  return { login, id, bot, ignoredBot, linked: isLinked, permission };
}

export function* trustedFeedbackSteps(
  q: Q,
  user: HostFeedbackActor,
  trust: FeedbackTrust,
  at: { itemId: string; pullNumber: number },
  drop?: DroppedFeedback,
): Steps<boolean> {
  const linked = user.bot ? [] : yield* itemWorkspaceGitHubMembersSteps(q, at.itemId);
  if (user.id !== null && trustedFeedbackAuthor(user, trust, linked, at)) return true;
  const author = feedbackAuthor(user, trust, linked);
  if (drop && author) yield* recordDroppedFeedbackSteps(q, author, drop, at);
  return false;
}

async function commentRules(name: string, filter: PullCommentFilter, trust: FeedbackTrust) {
  const appId = await filter.appId(name);
  const appLogin = filter.appLogin(name)?.toLowerCase();
  const { bots, markers } = trust;
  return (comment: HostFeedback, source: PullCommentRecord["source"]) => {
    if (source === "review" && comment.state !== "commented") return null;
    const { body, viaApp, id: commentId } = comment;
    if (body.includes(REVIEW_REPLY_MARKER)) return null;
    const author = comment.actor.login;
    const login = author?.toLowerCase();
    if (appId !== null && viaApp === appId) return null;
    if (login !== undefined && (login === appLogin || bots.includes(login))) return null;
    const isBot = comment.actor.bot || login?.endsWith("[bot]") || viaApp !== null;
    if (isBot && markers.some((marker) => marker !== "" && body.includes(marker))) return null;
    const inline = source === "inline";
    return {
      source,
      commentId,
      author,
      body,
      reviewId: inline ? comment.reviewId : source === "review" ? commentId : null,
      path: inline ? comment.path : null,
      line: inline ? comment.line : null,
    };
  };
}

/* Why: As the code host sent them, newest first. Paws trusts a person by the account ID inside. */
export async function preparePullCommentSync(
  item: WorkItemRecord,
  input: {
    owner: string;
    repo: string;
    number: number;
    read: () => Promise<readonly FeedbackBatch[]>;
  },
  filter: PullCommentFilter,
  now: () => number,
  members: () => Promise<readonly { id: number }[]>,
): Promise<((q: Q) => Steps<boolean>) | null> {
  const batches = await input.read().catch((error: unknown) => {
    journalCaught(error, "pull-comments.syncPullComments", item.id);
    return [];
  });
  if (batches.every(({ entries }) => entries.length === 0)) return null;
  const name = `${input.owner}/${input.repo}`;
  const users = batches.flatMap(({ entries }) => entries.map((entry) => entry.actor));
  const trust = await prepareFeedbackTrust(name, users, filter, members);
  const accept = await commentRules(name, filter, trust);
  const wait = await filter.commentWait?.(name);
  const receivedAt = now();
  return function* (q) {
    const current = yield* getWorkItemSteps(q, item.id);
    if (!current || ["merged", "completed", "cancelled"].includes(current.state)) return false;
    const pull = yield* getItemPullRequestSteps(q, item.id);
    if (pull?.pullNumber !== input.number) return false;
    let added = false;
    const linked = yield* itemWorkspaceGitHubMembersSteps(q, item.id);
    const at = { itemId: item.id, pullNumber: input.number };
    for (const { source, entries } of batches) {
      for (const entry of entries) {
        const accepted = accept(entry, source);
        if (
          !accepted ||
          entry.actor.id === null ||
          !trustedFeedbackAuthor(entry.actor, trust, linked, at)
        )
          continue;
        const receipt = yield* recordAndReactSteps(
          q,
          { ...accepted, itemId: item.id, pullNumber: input.number, receivedAt },
          wait,
        );
        added ||= receipt.recorded;
      }
    }
    return added;
  };
}

export type FeedbackDelivery = {
  repository: string;
  owner: string;
  repo: string;
  pullNumber: number;
  branch: string | null;
  source: PullCommentRecord["source"];
  feedback: HostFeedback;
};

export function feedbackDelivery({
  repository,
  pullNumber,
  detail,
}: CodeHostDelivery): FeedbackDelivery | null {
  if (
    !repository ||
    !pullNumber ||
    detail.kind !== "feedback" ||
    detail.action !== "published" ||
    !detail.feedback
  )
    return null;
  const [owner, repo, extra] = repository.split("/");
  if (!owner || !repo || extra !== undefined) return null;
  const { source, feedback } = detail;
  const branch = source === "conversation" ? null : detail.branch;
  // Security: A fork can reuse the name of the branch Paws pushed to the base repository.
  if (
    source !== "conversation" &&
    (!branch || detail.headRepositoryId === null || detail.headRepositoryId !== detail.repositoryId)
  )
    return null;
  return { repository, owner, repo, pullNumber, branch, source, feedback };
}

export function* feedbackItemSteps(
  q: Q,
  { owner, repo, branch, pullNumber }: FeedbackDelivery,
): Steps<WorkItemRecord | null> {
  if (branch === null) return yield* itemForPullSteps(q, owner, repo, pullNumber);
  const item = yield* itemForBranchSteps(q, owner, repo, branch);
  if (!item) return null;
  const opened = yield* getItemPullRequestSteps(q, item.id);
  return opened !== null && opened.pullNumber !== pullNumber ? null : item;
}

export async function prepareCommentDelivery(
  delivery: FeedbackDelivery,
  now: number,
  filter: PullCommentFilter = NO_FILTER,
  trust: FeedbackTrust = UNTRUSTED,
  wait?: PullFeedbackWait,
): Promise<((q: Q) => Steps<CommentReceipt>) | null> {
  const { repository, pullNumber, source, feedback: comment } = delivery;
  if (source === "review" && comment.state !== "commented") return null;
  const accept = await commentRules(repository, filter, trust);
  const accepted = accept(comment, source);
  if (!accepted) return null;
  const quiet = source === "review" ? wait : await filter.commentWait?.(repository);
  return function* (q: Q): Steps<CommentReceipt> {
    const item = yield* feedbackItemSteps(q, delivery);
    if (item === null) return NOT_RECORDED;
    const drop: DroppedFeedback = {
      repository,
      kind:
        source === "conversation"
          ? "issue_comment"
          : source === "review"
            ? "review"
            : comment.replyTo === null
              ? "review_comment"
              : "review_reply",
      githubId: comment.id,
      url: comment.url,
      body: comment.body,
      now,
    };
    const at = { itemId: item.id, pullNumber };
    if (!(yield* trustedFeedbackSteps(q, comment.actor, trust, at, drop))) return NOT_RECORDED;
    return yield* recordAndReactSteps(
      q,
      { ...accepted, itemId: item.id, pullNumber, receivedAt: now },
      quiet,
    );
  };
}

export type CommentReceipt = { recorded: boolean; enqueued: boolean };

const NOT_RECORDED: CommentReceipt = { recorded: false, enqueued: false };

function* recordAndReactSteps(
  q: Q,
  comment: Parameters<typeof recordPullCommentSteps>[1],
  wait: PullFeedbackWait | undefined,
): Steps<CommentReceipt> {
  const receipt = yield* recordPullCommentSteps(q, comment, wait);
  if (!receipt.recorded) return receipt;
  yield* seenReactionSteps(q, comment, comment.receivedAt);
  yield* feedbackSeenSteps(q, comment.itemId, comment.receivedAt);
  yield* feedbackNoticeSteps(q, comment.itemId, comment.receivedAt);
  return receipt;
}

export function* itemForPullSteps(
  q: Q,
  owner: string,
  repo: string,
  pullNumber: number,
): Steps<WorkItemRecord | null> {
  const id = yield* openItemIdForPullSteps(q, owner, repo, pullNumber);
  return id === null ? null : yield* getWorkItemSteps(q, id);
}

export async function handlePullComments(
  store: Db,
  itemId: string,
  caps: PullReviewCapabilities,
): Promise<PullReviewStep> {
  const started = caps.now();
  const open = await store.run((q) => pendingPullCommentsSteps(q, itemId));
  const failures = await store.run((q) => pendingPullCiFailuresSteps(q, itemId));
  if (open.length === 0 && failures.length === 0) return "done";
  const item = await store.run((q) => getWorkItemSteps(q, itemId));
  if (item === null || ENDED.has(item.state) || item.cancelRequested) {
    await store.run((q) => settlePullCommentsSteps(q, open, "dropped", caps.now()));
    await store.run((q) => settlePullCiFailuresSteps(q, failures, "dropped", caps.now()));
    return "dropped";
  }
  const ci = await store.run((q) => currentPullCiSteps(q, item, caps.now()));
  if (
    (await store.run((q) => settleCoveredSteps(q, open, caps.now()))) === open.length &&
    ci === null
  )
    return "done";
  if ((await store.run((q) => pendingChangeRequestsSteps(q, itemId))).length > 0) return "wait";
  const pullNumber = open.at(-1)?.pullNumber ?? ci!.pullNumber;
  if (item.state === "merge_queue") {
    const queue = await caps.leaveMergeQueue(item, pullNumber);
    if (queue === "queued") return "wait";
    if (queue === "merged" || queue === "closed") {
      await store.run(function* (q) {
        const comments = yield* pendingPullCommentsSteps(q, itemId);
        yield* settlePullCommentsSteps(q, comments, "dropped", caps.now());
      });
      await store.run(function* (q) {
        const pending = yield* pendingPullCiFailuresSteps(q, itemId);
        yield* settlePullCiFailuresSteps(q, pending, "dropped", caps.now());
      });
      return "dropped";
    }
  }
  if (item.state !== "merge_queue" || (await caps.busy(item))) return "wait";
  if (open.length > 0 && (await holdForReviewChecks(item, pullNumber, open[0]!.receivedAt, caps)))
    return "wait";
  const threads = open.length > 0 ? await caps.threads(item, pullNumber) : [];
  const findings = await caps.closeoutFindings(item);
  const head = await pullCiHead(store, item, pullNumber, caps.pullHead);
  if (head === "unreadable") return "wait";
  const conflict = (await caps.pullConflict?.(item, pullNumber)) ?? null;
  const limits = {
    ci: await caps.fixAttemptLimit(item, "ci"),
    review: await caps.fixAttemptLimit(item, "review"),
  };
  const job = { ready: false };
  const step = await store.transaction(function* (q): Steps<PullReviewStep> {
    const current = yield* getWorkItemSteps(q, item.id);
    if (current === null || current.version !== item.version || current.state !== "merge_queue")
      return "wait";
    const now = caps.now();
    const feedback = yield* pendingFeedbackSteps(
      q,
      current,
      { pullNumber, threads, findings, head, started },
      now,
    );
    if (!hasFeedback(feedback)) return "done";
    const { comments, digest, failure } = feedback;
    const rounds = yield* fixRoundsSteps(q, current.id);
    const limit = comments.length === 0 ? limits.ci : limits.review;
    if (rounds < limit) {
      const first = comments[0];
      const jobKey = first
        ? `review:${current.id}:${first.source}:${first.commentId}`
        : `ci:${current.id}:${failure!.head}`;
      const rebase =
        conflict !== null &&
        !(yield* rebaseReturnedForSteps(q, current.id, conflict.head)) &&
        (yield* rebaseBudgetForSteps(
          q,
          current.id,
          { ...conflict, files: null, reason: "merge" },
          now,
        )).allowed
          ? conflict
          : null;
      const restarted = yield* restartSteps(q, current, {
        reason: comments.length > 0 ? "review" : "ci",
        body: feedbackHandoff(rebase ? [REBASE_CONFLICT_INSTRUCTION] : [], feedback),
        jobKey,
        now,
        fix: feedbackFix(rebase?.base ? { triggers: { base: rebase.base } } : undefined, feedback),
      });
      if (restarted === null) return "wait";
      job.ready = restarted.armed;
      if (rebase)
        yield* recordRebaseReturnSteps(q, {
          itemId: current.id,
          jobId: restarted.id,
          candidate: rebase.head,
          reason: "merge",
          base: rebase.base,
          files: null,
          recordedAt: now,
        });
      yield* deliverFeedbackSteps(q, current, feedback, {
        jobKey,
        sessionId: caps.session(current),
        limit,
        now,
      });
      return "restarted";
    }
    const sessionId = caps.session(current);
    if (sessionId === null) {
      yield* settlePullCommentsSteps(q, comments, "dropped", now);
      if (failure !== null) yield* settlePullCiFailuresSteps(q, [failure], "dropped", now);
      return "dropped";
    }
    const asked = yield* askSteps(
      q,
      { itemId: current.id, runId: current.currentRunId, sessionId, version: current.version },
      "ci-help",
      comments.length > 0
        ? [
            `${authors(comments)} commented on pull request #${pullNumber}, and all ${limit} fix rounds are spent. Reply with guidance and Paws hands it to the agent with the comments, or stop the task.\n\n${digest}`,
            failure === null ? "" : pullCiHandoff(failure),
          ]
            .filter((part) => part !== "")
            .join("\n\n")
        : yield* pullCiQuestionSteps(q, failure!, limit),
      { reason: "budget_spent", now },
    );
    const targets = replyTargets({
      pullNumber,
      threads: knownThreads(threads),
      reviews: [],
      comments,
    });
    if (targets.length > 0)
      yield* recordReviewRepliesSteps(q, {
        itemId: current.id,
        restartKey: `ci-help:${asked.question.id}`,
        replies: targets,
        now,
      });
    yield* settlePullCommentsSteps(q, comments, "asked", now);
    if (failure !== null) yield* pullCiAskedSteps(q, { item: current, failure, limit, now });
    return "asked";
  });
  if (job.ready) emitJobReady(store);
  if (step !== "wait" && step !== "done") await caps.flush();
  return step;
}

export function commentDigest(
  comments: readonly PullCommentRecord[],
  threads: OpenThreads,
): string | null {
  const entries: ({ text: string } | { reviewId: number })[] = [];
  const reviews = new Map<number, PullCommentRecord[]>();
  for (const comment of comments) {
    if (comment.source === "conversation" || comment.reviewId === null) {
      if (comment.body.trim() !== "")
        entries.push({
          text: `${who(comment.author)} ${comment.source === "conversation" ? "in the conversation" : "commented"}:\n${indent(clip(comment.body.trim()))}`,
        });
      continue;
    }
    const group = reviews.get(comment.reviewId);
    if (group) group.push(comment);
    else {
      reviews.set(comment.reviewId, [comment]);
      entries.push({ reviewId: comment.reviewId });
    }
  }
  const rendered = entries
    .map((entry) => ("text" in entry ? entry.text : reviewEntry(entry.reviewId)))
    .filter((entry): entry is string => entry !== null);
  function reviewEntry(reviewId: number): string | null {
    const group = reviews.get(reviewId)!;
    const review = group.find((comment) => comment.source === "review");
    const own = knownThreads(threads).filter((thread) =>
      thread.comments.some((comment) => comment.reviewId === reviewId),
    );
    const lines = [`${who((review ?? group[0]!).author)} reviewed:`];
    if (review && review.body.trim() !== "") lines.push(indent(clip(review.body.trim())));
    if (own.length > 0)
      own.forEach((thread, index) => lines.push(indent(threadLines(thread, index + 1))));
    else
      for (const comment of group)
        if (comment.source === "inline" && comment.body.trim() !== "")
          lines.push(indent(`${where(comment)}${clip(comment.body.trim())}`));
    return lines.length > 1 ? lines.join("\n") : null;
  }
  if (rendered.length === 0) return null;
  const pull = comments[0]!.pullNumber;
  const lines = [`New comments on pull request #${pull}.`, ""];
  rendered.forEach((entry, index) => lines.push(`${index + 1}. ${entry}`, ""));
  if (threads === "not_available") lines.push(THREADS_NOT_AVAILABLE);
  return clip(lines.join("\n").trimEnd(), DIGEST_CHARS);
}

function where(comment: PullCommentRecord): string {
  if (!comment.path) return "";
  return `\`${comment.path}${comment.line === null ? "" : `:${comment.line}`}\`: `;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `   ${line}`)
    .join("\n");
}
