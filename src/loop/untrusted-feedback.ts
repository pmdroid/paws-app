import {
  ATTRIBUTION_SETTINGS_PATH,
  enqueueOutboxOnceSteps,
  claimUntrustedFeedbackNoticeSteps,
  getWorkItemSteps,
  recordUntrustedFeedbackSteps,
  untrustedFeedbackOutboxKey,
  untrustedFeedbackPostedSinceSteps,
  type Db,
  type Q,
  type Steps,
  type UntrustedFeedback,
  type UntrustedFeedbackKind,
} from "../db";
import {
  NOTICE_FOOTER,
  NOTICE_MARKER,
  noticeCommentId,
  type TrackerAdapter,
  type TrackerRequestOptions,
} from "../linear";

export const UNTRUSTED_FEEDBACK_COMMENT_OP = "linear.untrusted_feedback_comment";
const COMMENT_WINDOW_MS = 60 * 60_000;
const QUOTE_LIMIT = 1_000;

export type DroppedFeedback = {
  repository: string;
  kind: UntrustedFeedbackKind;
  githubId: unknown;
  url: unknown;
  body: unknown;
  now: number;
};

export type DroppedAuthor = {
  login: string | null;
  id: number | null;
  bot: boolean;
  ignoredBot: boolean;
  linked: boolean;
  permission: string | null;
};

type Reason = "unlinked" | "push" | "bot";

export function* recordDroppedFeedbackSteps(
  q: Q,
  author: DroppedAuthor,
  drop: DroppedFeedback,
  at: { itemId: string; pullNumber: number },
): Steps<void> {
  if (typeof drop.githubId !== "number") return;
  const row = yield* recordUntrustedFeedbackSteps(q, {
    itemId: at.itemId,
    repository: drop.repository,
    pullNumber: at.pullNumber,
    kind: drop.kind,
    githubId: drop.githubId,
    authorLogin: author.login,
    authorGithubId: author.id,
    linked: author.linked,
    permission: author.permission,
    url: typeof drop.url === "string" ? drop.url : null,
    body: typeof drop.body === "string" ? drop.body : "",
    createdAt: drop.now,
  });
  if (row === null || author.ignoredBot) return;
  if (yield* untrustedFeedbackPostedSinceSteps(q, row, drop.now - COMMENT_WINDOW_MS)) return;
  const item = yield* getWorkItemSteps(q, at.itemId);
  if (item === null) return;
  const reason: Reason = author.bot ? "bot" : author.linked ? "push" : "unlinked";
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: UNTRUSTED_FEEDBACK_COMMENT_OP,
    idempotencyKey: untrustedFeedbackOutboxKey(row.id),
    payload: {
      id: noticeCommentId(row.id),
      issueId: item.linearIssueId,
      feedbackId: row.id,
      reason,
    },
    now: drop.now,
  });
}

export async function deliverUntrustedFeedbackComment(
  payload: Record<string, unknown>,
  tracker: TrackerAdapter,
  options: TrackerRequestOptions,
  store: Db | undefined,
  publicUrl: string | undefined,
  now: number,
): Promise<void> {
  const { id, issueId, feedbackId, reason } = payload;
  if (
    typeof id !== "string" ||
    typeof issueId !== "string" ||
    typeof feedbackId !== "string" ||
    (reason !== "unlinked" && reason !== "push" && reason !== "bot") ||
    !store ||
    !tracker.createIssueComment
  )
    throw new Error("Linear issue comment is unavailable.");
  const row = await store.transaction((q) =>
    claimUntrustedFeedbackNoticeSteps(q, feedbackId, now, COMMENT_WINDOW_MS),
  );
  if (row === null) return;
  const body = untrustedFeedbackCommentBody(row, reason, publicUrl);
  await tracker.createIssueComment({ id, issueId, body }, options);
}

const WROTE: Record<UntrustedFeedbackKind, string> = {
  review: "reviewed",
  review_comment: "commented on a line of",
  issue_comment: "commented on",
  review_reply: "replied to a review thread on",
};

export function untrustedFeedbackCommentBody(
  row: UntrustedFeedback,
  reason: Reason,
  publicUrl?: string,
): string {
  const author = row.authorLogin ? `**${row.authorLogin}**` : "Someone";
  const pull = `${row.repository}#${row.pullNumber}`;
  const settings = publicUrl
    ? `${publicUrl.replace(/\/+$/, "")}${ATTRIBUTION_SETTINGS_PATH}`
    : ATTRIBUTION_SETTINGS_PATH;
  const why = {
    unlinked: `isn't a Paws member with a linked GitHub account. A member can link theirs in [Settings › Account](${settings}).`,
    push: `can't push to ${row.repository}.`,
    bot: "is a bot this repository's paws.yaml doesn't follow.",
  }[reason];
  const text = row.body.length > QUOTE_LIMIT ? `${row.body.slice(0, QUOTE_LIMIT)}…` : row.body;
  const quote = (text.trim() || "(no text)")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return [
    `${author} ${WROTE[row.kind]} ${pull}, and Paws didn't send it to the agent: the author ${why}`,
    quote,
    ...(row.url ? [`[Full comment on GitHub](${row.url})`] : []),
    NOTICE_FOOTER,
    NOTICE_MARKER,
  ].join("\n\n");
}
