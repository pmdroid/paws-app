import {
  enqueueOutboxOnceSteps,
  getWorkItemSteps,
  recordUntrustedFeedbackSteps,
  untrustedFeedbackOutboxKey,
  untrustedFeedbackPostedSinceSteps,
  type Q,
  type Steps,
  type UntrustedFeedback,
  type UntrustedFeedbackKind,
} from "../db";

const NOTICE_FOOTER = "To send it to the agent, reply in this issue's Paws session.";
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
  if (item?.sessionId == null) return;
  const reason: Reason = author.bot ? "bot" : author.linked ? "push" : "unlinked";
  yield* enqueueOutboxOnceSteps(q, {
    target: "linear",
    op: "activity",
    orderingKey: item.sessionId,
    idempotencyKey: untrustedFeedbackOutboxKey(row.id),
    payload: {
      sessionId: item.sessionId,
      itemId: item.id,
      kind: "thought",
      body: untrustedFeedbackCommentBody(row, reason),
    },
    now: drop.now,
  });
}

const WROTE: Record<UntrustedFeedbackKind, string> = {
  review: "reviewed",
  review_comment: "commented on a line of",
  issue_comment: "commented on",
  review_reply: "replied to a review thread on",
};

export function untrustedFeedbackCommentBody(row: UntrustedFeedback, reason: Reason): string {
  const author = row.authorLogin ? `**${row.authorLogin}**` : "Someone";
  const pull = `${row.repository}#${row.pullNumber}`;
  const why = {
    unlinked: `isn't a Paws member with a linked GitHub account. A member can link theirs in Settings › Connections.`,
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
  ].join("\n\n");
}
