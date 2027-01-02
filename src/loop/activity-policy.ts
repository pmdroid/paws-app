import type { TrackerSession } from "../db";

const QUIET_THOUGHT =
  /^(turn:ack:|understood:|fresh-budget:|link-ask-reply:|merged:|completed-without-pull:|closed:completed:)|:wait:/;

export function activityDetail(kind: string, idempotencyKey: string): TrackerSession["updates"] {
  if (kind === "elicitation" || kind === "error" || kind === "response") return "quiet";
  if (kind !== "thought") return "standard";
  if (QUIET_THOUGHT.test(idempotencyKey)) return "quiet";
  return idempotencyKey.startsWith("update:") ? "detailed" : "standard";
}
