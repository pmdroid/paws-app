import {
  emitJobReady,
  markReviewReplyPostedSteps,
  recordReviewRepliesSteps,
  getRunSteps,
  getWorkItemSteps,
  markRunSteps,
  reportReviewRepliesSteps,
  restartsSinceHumanTurnSteps,
  unpostedReviewRepliesSteps,
  unreportedReviewRepliesSteps,
  type Db,
  type Q,
  type Steps,
  type NewReviewReply,
  type PullCommentRecord,
  type PullReviewRecord,
  type ReviewReplyOutcome,
  type ReviewReplyRecord,
  type WorkItemRecord,
} from "../db";
import { hostPart } from "../code-host";
import { readyValue } from "../git";
import type { CodeHost, HostThread, RepositoryId } from "../plugins";
import { askSteps, restartSteps } from "./operations";
import {
  prepareFeedbackTrust,
  trustedFeedbackAuthor,
  type PullCommentFilter,
} from "./pull-comments";
import type { ReviewThread } from "./review-threads";

// Why: Marks a comment Paws posted as a review reply, so it never comes back as a new comment.
export const REVIEW_REPLY_MARKER = "<!-- paws-review-reply -->";

function botName(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, "");
}

export function isPawsComment(
  comment: { author: string | null; body: string },
  appLogin: string | null,
): boolean {
  if (comment.body.includes(REVIEW_REPLY_MARKER)) return true;
  return (
    appLogin !== null && comment.author !== null && botName(comment.author) === botName(appLogin)
  );
}

export function withoutPawsComments(
  threads: readonly ReviewThread[],
  appLogin: string | null,
): ReviewThread[] {
  return threads.flatMap((thread) => {
    const comments = thread.comments.filter((comment) => !isPawsComment(comment, appLogin));
    return comments.length === 0
      ? []
      : [{ ...thread, comments, openerBot: openerBot(thread, appLogin) }];
  });
}

function openerBot(thread: ReviewThread, appLogin: string | null = null): boolean {
  if (thread.openerBot !== undefined) return thread.openerBot;
  const first = thread.comments[0];
  return first?.bot === true && !isPawsComment(first, appLogin);
}

export async function withoutUntrustedComments(
  threads: readonly ReviewThread[],
  repository: string,
  filter: PullCommentFilter,
  linked: readonly { id: number }[],
  at: { itemId: string; pullNumber: number },
): Promise<ReviewThread[]> {
  const user = (comment: ReviewThread["comments"][number]) => ({
    login: comment.author,
    id: comment.authorId ?? null,
    bot: comment.bot === true,
  });
  const users = threads.flatMap((thread) => thread.comments.map(user));
  const trust = await prepareFeedbackTrust(repository, users, filter, async () => linked);
  return threads.flatMap((thread) => {
    const comments = thread.comments.filter((comment) =>
      trustedFeedbackAuthor(user(comment), trust, linked, at),
    );
    return comments.length === 0 ? [] : [{ ...thread, comments, openerBot: openerBot(thread) }];
  });
}

const EXCERPT_CHARS = 160;

export function replyTargets(input: {
  pullNumber: number;
  threads: readonly ReviewThread[];
  reviews: readonly Pick<PullReviewRecord, "reviewId" | "reviewer" | "body">[];
  comments: readonly PullCommentRecord[];
  appLogin?: string | null;
}): NewReviewReply[] {
  const appLogin = input.appLogin ?? null;
  const own = (author: string | null, body: string) => isPawsComment({ author, body }, appLogin);
  const threads = withoutPawsComments(input.threads, appLogin);
  const reviews = input.reviews.filter((review) => !own(review.reviewer, review.body));
  const comments = input.comments.filter((comment) => !own(comment.author, comment.body));
  const reviewIds = new Set<number>([
    ...reviews.map((review) => review.reviewId),
    ...comments.flatMap((comment) =>
      comment.source !== "conversation" && comment.reviewId !== null ? [comment.reviewId] : [],
    ),
  ]);
  const inlineIds = new Set(
    comments.filter((comment) => comment.source === "inline").map((c) => c.commentId),
  );
  const targets: Omit<NewReviewReply, "number">[] = [];
  const answered = new Set<number>();
  for (const thread of threads) {
    const first = thread.comments[0];
    if (!first) continue;
    const belongs = thread.comments.some(
      (comment) =>
        (comment.reviewId !== null && reviewIds.has(comment.reviewId)) ||
        (comment.databaseId !== undefined && inlineIds.has(comment.databaseId)),
    );
    if (!belongs) continue;
    for (const comment of thread.comments)
      if (comment.databaseId !== undefined) answered.add(comment.databaseId);
    targets.push({
      pullNumber: input.pullNumber,
      target: "thread",
      commentId: first.databaseId ?? null,
      threadId: thread.id ?? null,
      author: first.author,
      authorBot: openerBot(thread),
      excerpt: excerpt(
        `${thread.path ? `${thread.path}${thread.line === null ? "" : `:${thread.line}`}: ` : ""}${first.body}`,
      ),
    });
  }
  for (const comment of comments)
    if (comment.source === "inline" && !answered.has(comment.commentId))
      targets.push({
        pullNumber: input.pullNumber,
        target: "thread",
        commentId: comment.commentId,
        threadId: null,
        author: comment.author,
        excerpt: excerpt(
          `${comment.path ? `${comment.path}${comment.line === null ? "" : `:${comment.line}`}: ` : ""}${comment.body}`,
        ),
      });
  for (const review of reviews)
    if (review.body.trim() !== "")
      targets.push({
        pullNumber: input.pullNumber,
        target: "review",
        commentId: review.reviewId,
        threadId: null,
        author: review.reviewer,
        excerpt: excerpt(review.body),
      });
  for (const comment of comments)
    if ((comment.source === "review" || comment.source === "conversation") && comment.body.trim())
      targets.push({
        pullNumber: input.pullNumber,
        target: comment.source,
        commentId: comment.commentId,
        threadId: null,
        author: comment.author,
        excerpt: excerpt(comment.body),
      });
  return targets.map((target, index) => ({ ...target, number: index + 1 }));
}

export function replyListSection(targets: readonly NewReviewReply[]): string {
  if (targets.length === 0) return "";
  return [
    "Reply list. Paws replies to each entry on the pull request after Closeout accepts your fix, and resolves the threads you fixed. A bot's thread answered without a code change is resolved too; a person's thread answered without a code change stays open for them. Do not reply or resolve on GitHub yourself. End your final message with a `Review replies` section that has one line for every entry, in this form:",
    "R1 fixed: what you changed",
    "R2 not changed: your answer to a question or note",
    "R3 not changed: why you left it, for the reviewer to decide",
    EACH_ENTRY,
    "",
    ...targets.map(entryLine),
  ].join("\n");
}

const EACH_ENTRY =
  "Answer each comment in its own entry. A summary saying you fixed everything is not a reply, and Paws does not accept your turn until every entry has its own.";

function entryLine(target: NewReviewReply): string {
  return `R${target.number}. ${target.target === "thread" ? "Thread" : target.target === "review" ? "Review" : "Comment"} by ${target.author ? `@${target.author}` : "someone"}: ${target.excerpt}`;
}

export const REPLY_SEND_BACKS = 2;

type ReplyCheck = {
  item: WorkItemRecord;
  runId: string;
  sessionId: string | null;
  finalMessage: string;
  now: number;
};

export async function checkReviewReplies(
  store: Db,
  input: ReplyCheck,
): Promise<"complete" | "sent_back" | "asked" | "stale"> {
  const { item } = input;
  if ((await store.run((q) => unreportedReviewRepliesSteps(q, item.id))).length === 0)
    return "complete";
  try {
    const checked = await store.transaction((q) => checkOpenRepliesSteps(q, input));
    if (checked.armed) emitJobReady(store);
    return checked.outcome;
  } catch (error) {
    if (error instanceof StaleTurnEnd) return "stale";
    throw error;
  }
}

class StaleTurnEnd extends Error {}

function* checkOpenRepliesSteps(
  q: Q,
  input: ReplyCheck,
): Steps<{ outcome: "complete" | "sent_back" | "asked"; armed: boolean }> {
  const { item, now } = input;
  const current = yield* getWorkItemSteps(q, item.id);
  if (current?.version !== item.version) throw new StaleTurnEnd();
  const open = yield* unreportedReviewRepliesSteps(q, item.id);
  if (open.length === 0) return { outcome: "complete", armed: false };
  const reports = parseReviewReplies(input.finalMessage);
  const missing = open.filter((reply) => !reports.has(reply.number));
  const complete = missing.length === 0 || input.sessionId === null;
  yield* reportReviewRepliesSteps(q, item.id, reports, now, !complete);
  if (complete) return { outcome: "complete", armed: false };
  /* Why: The round is the restart that handed off the open entries. A later handoff deletes the
   * open entries of earlier ones, so they share it; the newest row decides should that ever
   * change.
   */
  const round = open.reduce((a, b) => (b.id > a.id ? b : a)).restartKey;
  const prefix = `review-replies:${round}:`;
  const sent = yield* restartsSinceHumanTurnSteps(q, item.id, prefix);
  const list = missing.map(entryLine).join("\n");
  if (sent < REPLY_SEND_BACKS) {
    const job = yield* restartSteps(q, item, {
      reason: "follow_up",
      body: `Your turn ended without a reply to every entry of the reply list. ${EACH_ENTRY} End your final message with a \`Review replies\` section that answers these entries, one line each, as \`R<n> fixed: …\` or \`R<n> not changed: …\`:\n\n${list}`,
      jobKey: `${prefix}${item.version}`,
      now,
    });
    if (job === null) throw new StaleTurnEnd();
    return { outcome: "sent_back", armed: job.armed };
  }
  yield* askSteps(
    q,
    { itemId: item.id, runId: input.runId, sessionId: input.sessionId!, version: item.version },
    "agent",
    `The agent ended its fix turn ${sent + 1} times without its own reply to every pull request comment it was given, so Closeout has not started. Still without a reply:\n\n${list}\n\nTell the agent how to answer them.`,
    { now },
  );
  if ((yield* getRunSteps(q, input.runId))?.status === "active")
    yield* markRunSteps(q, input.runId, "ended", now);
  return { outcome: "asked", armed: false };
}

export async function recordReplyTargets(
  store: Db,
  itemId: string,
  restartKey: string,
  targets: readonly NewReviewReply[],
  now: number,
): Promise<void> {
  await store.run((q) =>
    recordReviewRepliesSteps(q, { itemId, restartKey, replies: targets, now }),
  );
}

const LINE =
  /^[\s>*_-]*\**R(\d{1,3})\**[.:)]?\s*\**(fixed|answered|not[\s_-]?changed|declined|won't fix|wont fix)\**\s*[:.–—-]\s*(.+)$/i;

export function parseReviewReplies(
  text: string,
): Map<number, { outcome: Exclude<ReviewReplyOutcome, "unreported">; reply: string }> {
  const reports = new Map<
    number,
    { outcome: Exclude<ReviewReplyOutcome, "unreported">; reply: string }
  >();
  for (const line of text.split("\n")) {
    const match = LINE.exec(line.trim());
    if (!match) continue;
    const word = match[2]!.toLowerCase();
    const outcome = word === "fixed" ? "fixed" : word === "answered" ? "answered" : "not_changed";
    const reply = match[3]!.trim();
    if (/[\p{L}\p{N}\p{So}]/u.test(reply)) reports.set(Number(match[1]), { outcome, reply });
  }
  return reports;
}

const DECISION_LINE =
  /^[*_-]*\s*\**(F[0-9a-f]{6})\**[.:)]?\s*\**(fixed|declined|not[\s_-]?changed|won't fix|wont fix)\**\s*[:.–—-]\s*(.+)$/i;
const DECISION_HEADING = /^(#{1,6}\s*)?[*_]*finding decisions[*_]*:?[*_]*$/i;

export function parseFindingDecisions(
  text: string,
  ids: ReadonlySet<string>,
): Map<string, { decision: "fixed" | "declined"; reason: string }> {
  const decisions = new Map<string, { decision: "fixed" | "declined"; reason: string }>();
  const lines = text.split("\n").map((line) => line.trim());
  const heading = lines.findLastIndex((line) => DECISION_HEADING.test(line));
  if (heading === -1) return decisions;
  for (const line of lines.slice(heading + 1)) {
    if (line === "") continue;
    const match = DECISION_LINE.exec(line);
    if (!match) break;
    const id = `F${match[1]!.slice(1).toLowerCase()}`;
    const reason = match[3]!.trim();
    if (!ids.has(id) || reason === "") continue;
    decisions.set(id, {
      decision: match[2]!.toLowerCase() === "fixed" ? "fixed" : "declined",
      reason,
    });
  }
  return decisions;
}

export type ReviewReplyHost = Readonly<{
  host: Pick<CodeHost, "threads"> & {
    changes: Pick<CodeHost["changes"], "comment" | "comments">;
  };
  repository: RepositoryId;
  appLogin: string | null;
}>;

export async function postReviewReplies(
  store: Db,
  input: { itemId: string; pullNumber: number; head: string; now: () => number },
  { host, repository, appLogin }: ReviewReplyHost,
): Promise<number> {
  const change = { repository, number: input.pullNumber };
  const part = hostPart(host, "threads");
  const threads = "state" in part ? null : part;
  let posted = 0;
  const errors: unknown[] = [];
  const replies = await store.run((q) =>
    unpostedReviewRepliesSteps(q, input.itemId, input.pullNumber),
  );
  if (replies.length === 0) return 0;
  const list = once(async () => {
    const answer = await threads!.list(change);
    if (answer.known) return answer.value;
    throw new Error(`Review threads read failed: ${answer.reason}`);
  });
  const conversation = once(async () => readyValue(await host.changes.comments(change)));
  for (const reply of replies) {
    try {
      const thread =
        threads &&
        (await replyThread(reply, list, appLogin).catch((error: unknown) => {
          errors.push(error);
          return null;
        }));
      const body = replyBody(reply, input.head);
      const there = thread
        ? ((await list()).find(({ id }) => id === thread.id)?.comments ?? [])
        : await conversation();
      if (!there.some((comment) => comment.body.includes(replyMark(reply)))) {
        if (threads && thread) readyValue(await threads.reply(change, thread.id, body));
        else readyValue(await host.changes.comment(change, quoted(reply, body)));
        posted += 1;
      }
      let resolved = false;
      if (threads && thread && !thread.resolved && closes(reply, thread.authorBot))
        try {
          readyValue(await threads.resolve(change, thread.id));
          resolved = true;
        } catch (error) {
          errors.push(error);
        }
      await store.run((q) => markReviewReplyPostedSteps(q, reply.id, input.now(), resolved));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "Posting the review replies failed");
  return posted;
}

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | null = null;
  return () => (answer ??= read());
}

async function replyThread(
  reply: ReviewReplyRecord,
  list: () => Promise<readonly HostThread[]>,
  appLogin: string | null,
): Promise<{ id: string; resolved: boolean; authorBot: boolean } | null> {
  if (reply.target !== "thread") return null;
  if (reply.threadId !== null)
    return { id: reply.threadId, resolved: false, authorBot: reply.authorBot };
  const { commentId } = reply;
  if (commentId === null) return null;
  const thread = (await list()).find(({ comments }) =>
    comments.some((comment) => comment.id === String(commentId)),
  );
  if (!thread) return null;
  const { id, resolved } = thread;
  return { id, resolved, authorBot: startedByBot(thread, appLogin) };
}

function startedByBot({ comments }: HostThread, appLogin: string | null): boolean {
  const first = comments[0];
  return (
    first?.author?.bot === true &&
    !isPawsComment({ author: first.author.login, body: first.body }, appLogin)
  );
}

function closes(reply: ReviewReplyRecord, authorBot: boolean): boolean {
  if (reply.outcome === "fixed") return true;
  return authorBot && (reply.outcome === "not_changed" || reply.outcome === "answered");
}

function replyBody(reply: ReviewReplyRecord, head: string): string {
  const text = reply.reply?.trim() ?? "";
  const lead =
    reply.outcome === "fixed"
      ? `**Fixed** in ${head.slice(0, 7)}. ${text}`
      : reply.outcome === "answered"
        ? `**Answered.** ${text}`
        : reply.outcome === "not_changed"
          ? `**Not changed.** ${text}`
          : "Paws gave this comment to the agent, but the agent did not report on it. Leaving it open for a reviewer.";
  return `${lead.trim()}\n\n${replyMark(reply)}\n${REVIEW_REPLY_MARKER}`;
}

// Why: Paws can die between posting a reply and saving that, so the reply itself says which one it is.
function replyMark({ id }: ReviewReplyRecord): string {
  return `<!-- paws-review-reply:${id} -->`;
}

function quoted(reply: ReviewReplyRecord, body: string): string {
  const who = reply.author ? `@${reply.author}` : "Reviewer";
  return `> ${who}: ${reply.excerpt}\n\n${body}`;
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= EXCERPT_CHARS ? flat : `${flat.slice(0, EXCERPT_CHARS - 1)}…`;
}
