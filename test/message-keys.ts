import type { MessageAbout, MessageAuthor, NewOutbox } from "../src/db";

/* Why: How Paws read a message before it saved what the message is about. The migration fills old rows by these rules, so tests compare both, and fixtures with a key get their facts here. */
const ABOUT: readonly [prefix: string, about: MessageAbout][] = [
  ["pull-request-opened:", "opened"],
  ["pull-request-ready:", "ready"],
  ["merged:", "merged"],
  ["closed:", "closed"],
  ["fail:", "failed"],
  ["cap:", "limit"],
  ["command:stop:", "stopped"],
];
const KEPT = [
  "pull-request-ready:",
  "merged:",
  "closed:",
  "parent-summary:",
  "link-ask-reminder:",
  "paused-runner:",
];

export const oldAbout = (key: string) => ABOUT.find(([prefix]) => key.startsWith(prefix))?.[1];

export function activityFacts(sourceKey: string): {
  about?: MessageAbout;
  author?: MessageAuthor;
} {
  const [, key] = /^(?:post|outbox):(.*)$/s.exec(sourceKey) ?? [];
  const about = key === undefined ? undefined : oldAbout(key);
  const author: MessageAuthor | undefined = /^paws-action:(message|message-queued):/.test(sourceKey)
    ? "person_message"
    : sourceKey.startsWith("paws-action:")
      ? "person"
      : sourceKey.startsWith("post:update:")
        ? "agent"
        : undefined;
  return { ...(about ? { about } : {}), ...(author ? { author } : {}) };
}

/* Invariant: `owners` are the items and runs that exist, as the migration checks them. */
export function outboxFacts(
  key: string,
  owners: (id: string) => boolean = () => true,
): Pick<NewOutbox, "about" | "concerns" | "kept"> & { payload: Record<string, unknown> } {
  const [first = "", second = "", third = ""] = key.split(":");
  const about = key.startsWith("paws-answer:") ? "answer" : oldAbout(key);
  const owner = first === "cap" || first === "fail" ? second : first;
  const verdict = /^[^:]+:verdict:(.+):([^:]+)$/.exec(key);
  return {
    ...(about ? { about } : {}),
    ...(owners(owner) ? { concerns: owner } : {}),
    ...(KEPT.some((prefix) => key.startsWith(prefix)) ? { kept: true as const } : {}),
    payload: {
      ...(second === "pr" ? { pullNumber: Number(third) } : {}),
      ...(verdict ? { verdict: { head: verdict[1], outcome: verdict[2] } } : {}),
    },
  };
}
