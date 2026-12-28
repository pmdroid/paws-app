import { parseQuestionDetailResponse } from "../contract";
import { LINK_ASK_ANCHORS } from "./link-ask";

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
