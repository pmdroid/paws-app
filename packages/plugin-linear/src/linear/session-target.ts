import type { IssueSessionTarget } from "../../../../src/plugins/api";

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const ISSUE_KEY = /^[a-z][a-z0-9]{0,15}-[1-9][0-9]{0,8}$/i;

export function parseLinearSessionTarget(value: string): IssueSessionTarget | { refused: string } {
  const input = value.trim();
  if (UUID.test(input)) return { kind: "issue", id: input };
  if (ISSUE_KEY.test(input)) return { kind: "issue", id: input.toUpperCase() };
  if (!URL.canParse(input))
    return { refused: "Enter an issue identifier or a Linear issue or comment link." };
  const url = new URL(input);
  if (url.origin !== "https://linear.app" || url.username || url.password)
    return { refused: "Use a link from linear.app." };
  if (url.hash) {
    const id = url.hash.replace(/^#comment-/, "");
    return UUID.test(id)
      ? { kind: "comment", id }
      : { refused: "Copy the link to the root comment thread." };
  }
  const issue = /\/issue\/([^/]+)/.exec(url.pathname)?.[1] ?? "";
  return ISSUE_KEY.test(issue)
    ? { kind: "issue", id: issue.toUpperCase() }
    : { refused: "Use a Linear issue link or copy the link to a root comment thread." };
}
