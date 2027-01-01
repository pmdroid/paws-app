import type { SessionMessageFacts } from "../src/db";

const ABOUT: Record<string, SessionMessageFacts["about"]> = {
  ...{ "pull-request-opened": "opened", "pull-request-ready": "ready", "command:stop": "stopped" },
  ...{ merged: "merged", closed: "closed", fail: "failed", cap: "limit" },
  ...{ "disk-full": "disk_full", "linear-comments-waiting": "comments_waiting" },
};

/* Why: What a saver says about a message. Fixtures that are written as keys get their facts here. */
export function activityFacts(sourceKey: string): SessionMessageFacts {
  const [, prefix = ""] = /^(?:post|outbox):(command:stop|[^:]+):/.exec(sourceKey) ?? [];
  if (ABOUT[prefix]) return { about: ABOUT[prefix] };
  if (/^paws-action:(message|message-queued):/.test(sourceKey)) return { author: "person_message" };
  if (sourceKey.startsWith("paws-action:")) return { author: "person" };
  return prefix === "update" ? { author: "agent" } : {};
}
