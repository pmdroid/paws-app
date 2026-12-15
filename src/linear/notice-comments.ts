import { isRecord } from "./read";
import { stableUuid } from "./sub-issues";

export const NOTICE_MARKER = "<!-- paws-untrusted-feedback -->";
export const NOTICE_FOOTER = "To send it to the agent, reply in this issue's Paws session.";

export function noticeCommentId(seed: string): string {
  return stableUuid(`paws:untrusted-feedback:${seed}`);
}

export function mentionsNoticeComment(text: unknown): boolean {
  return typeof text === "string" && (text.includes(NOTICE_MARKER) || text.includes(NOTICE_FOOTER));
}

export function isNoticeComment(comment: unknown): boolean {
  return isRecord(comment) && mentionsNoticeComment(comment["body"]);
}
