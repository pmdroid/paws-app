import { aliasApiPath, parseAliasResponse } from "../aliases";
import { parseQuestionDetailResponse, questionPath } from "../contract";
import { LINK_ASK_ANCHORS } from "./link-ask";
import type { Route } from "./route";

type IssueAlias = Extract<Route, { view: "alias" }>;

export function issueAliasPath({ kind, id }: IssueAlias): string {
  return kind === "questions" ? questionPath(id) : aliasApiPath(kind, id);
}

export function issueAliasTarget(
  { kind, id }: IssueAlias,
  body: unknown,
): { issueId: string; hash?: string } {
  if (kind === "questions") {
    const parsed = parseQuestionDetailResponse(body);
    if (!parsed.ok) throw new Error(parsed.error);
    const { question } = parsed.response;
    if (question.id !== id) throw new Error("The engine returned another question");
    return {
      issueId: question.itemId,
      hash: question.linkAsk ? `#${LINK_ASK_ANCHORS[question.linkAsk.kind]}` : "#issue-questions",
    };
  }
  const parsed = parseAliasResponse(body);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}
