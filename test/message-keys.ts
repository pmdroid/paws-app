import type { MessageAbout, MessageAuthor } from "../src/db";

const ABOUT: Record<string, MessageAbout> = {
  "pull-request-opened": "opened",
  "pull-request-ready": "ready",
  merged: "merged",
  closed: "closed",
  fail: "failed",
  cap: "limit",
  "command:stop": "stopped",
};

/* Why: What the migration reads out of an old key. Fixtures that are written as keys get their facts here. */
export function activityFacts(sourceKey: string): {
  about?: MessageAbout;
  author?: MessageAuthor;
} {
  const [, prefix] = /^(?:post|outbox):(command:stop|[^:]+):/.exec(sourceKey) ?? [];
  const about = sourceKey.startsWith("outbox:pull-request-opened:") ? "ready" : ABOUT[prefix ?? ""];
  if (about) return { about };
  if (/^paws-action:(message|message-queued):/.test(sourceKey)) return { author: "person_message" };
  if (sourceKey.startsWith("paws-action:")) return { author: "person" };
  return sourceKey.startsWith("post:update:") ? { author: "agent" } : {};
}
