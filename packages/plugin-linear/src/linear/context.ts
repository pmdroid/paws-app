import type { AcceptedLinearEvent } from "./events";
import { isNoticeComment, mentionsNoticeComment } from "./notice-comments";
import { isRecord, readString } from "./read";

export type LinearSessionContext = {
  promptContext: string | null;
  issue: unknown;
  comment: unknown;
  previousComments: readonly unknown[];
  guidance: readonly unknown[];
};

export function parseLinearSessionContext(payload: string): LinearSessionContext {
  const data: unknown = JSON.parse(payload);
  const root = isRecord(data) ? data : {};
  const session = isRecord(root["agentSession"]) ? root["agentSession"] : {};
  return {
    promptContext: readString(root, "promptContext"),
    issue: session["issue"] ?? null,
    comment: isNoticeComment(session["comment"]) ? null : (session["comment"] ?? null),
    previousComments: Array.isArray(root["previousComments"]) ? root["previousComments"] : [],
    guidance: Array.isArray(root["guidance"]) ? root["guidance"] : [],
  };
}

export function webhookIssue(event: AcceptedLinearEvent) {
  if (
    event.source !== "webhook" ||
    event.action !== "created" ||
    !event.issueId ||
    !event.sessionId
  )
    return null;
  const { issue } = parseLinearSessionContext(event.payload);
  if (!isRecord(issue)) return null;
  const identifier = readString(issue, "identifier");
  const title = readString(issue, "title");
  return identifier && title
    ? {
        identifier,
        title,
        ...(Object.hasOwn(issue, "description")
          ? { description: readString(issue, "description") }
          : {}),
      }
    : null;
}

export function renderLinearSessionContext(unfiltered: LinearSessionContext): string {
  const context = {
    ...unfiltered,
    promptContext: mentionsNoticeComment(unfiltered.promptContext)
      ? null
      : unfiltered.promptContext,
    comment: isNoticeComment(unfiltered.comment) ? null : unfiltered.comment,
    previousComments: unfiltered.previousComments.filter((comment) => !isNoticeComment(comment)),
  };
  const instructions =
    "Linear session instructions follow. Apply workspace and team guidance, with the nearest team-specific guidance taking precedence when instructions conflict. Previous comments provide conversation context; the comment that initiated this session provides the user's request.";
  const structured = {
    issue: context.issue,
    comment: context.comment,
    previousComments: context.previousComments,
    guidance: context.guidance,
  };
  if (
    !context.promptContext &&
    !context.issue &&
    !context.comment &&
    !context.previousComments.length &&
    !context.guidance.length
  )
    return "";
  return [instructions, context.promptContext ?? "", JSON.stringify(structured)]
    .filter(Boolean)
    .join("\n\n");
}
