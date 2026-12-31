import { parseQuestionDetailResponse, type IssueDetailResponse } from "../contract";
import { LINK_ASK_ANCHORS } from "./link-ask";
import type { Route } from "./route";

export function questionTarget(id: string, body: unknown): { issueId: string; hash: string } {
  const parsed = parseQuestionDetailResponse(body);
  if (!parsed.ok) throw new Error(parsed.error);
  const { question } = parsed.response;
  if (question.id !== id) throw new Error("The engine returned another question");
  return {
    issueId: question.itemId,
    hash: question.linkAsk ? `#${LINK_ASK_ANCHORS[question.linkAsk.kind]}` : "#issue-questions",
  };
}

/* Why: Links in trackers, webhooks and other apps name the work by its id. The page shows it under its key. */
export function itemLinkTarget(
  route: Route,
  detail: Pick<IssueDetailResponse, "issue"> | null,
): string | null {
  if (route.view !== "issues" || route.id === null || !detail) return null;
  const { id, workItemId } = detail.issue;
  return id !== route.id && workItemId === route.id ? id : null;
}
