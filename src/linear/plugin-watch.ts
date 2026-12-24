import type { IssueProviderEvent, IssueWebhookResult } from "../plugins";
import { parseLinearIssueClosed } from "./administration";
import { sessionCreatedKey, type AcceptedLinearEvent } from "./events";
import { journalCaught } from "../journal";
import { isRecord } from "./read";

/** One thing a Linear webhook path does, or would do, with a delivery. */
export type LinearPathAct =
  | { kind: "start"; issueId: string; key: string }
  | { kind: "close"; issueId: string; outcome: NonNullable<IssueProviderEvent["outcome"]> }
  | { kind: "change"; issueId: string }
  | { kind: "session_input"; sessionId: string }
  | { kind: "refused"; reason: string };

/** What the built-in Linear path did beside what the Linear plugin would have done. */
export type LinearPathComparison = {
  builtin: readonly LinearPathAct[];
  plugin: readonly LinearPathAct[];
  matches: boolean;
  /** One plain sentence per difference, empty when they match. */
  differences: readonly string[];
};

/**
 * What the built-in path did with a verified delivery, from its parsed event and its HTTP status.
 * It follows the process's Linear event handler: a created session starts work, a prompt or stop
 * goes to the session, an issue moved to a closed state closes its work, and every webhook Issue
 * delivery with an organization and an issue id is also a change (the handler reconciles the
 * issue after closing it).
 */
export function builtinActs(event: AcceptedLinearEvent, status: number): LinearPathAct[] {
  if (status < 200 || status > 299) return [{ kind: "refused", reason: `status ${status}` }];
  if (event.action === "created") {
    if (event.sessionId === null || event.issueId === null) return [];
    return [{ kind: "start", issueId: event.issueId, key: sessionCreatedKey(event.sessionId) }];
  }
  if (event.action === "prompted")
    return event.sessionId === null ? [] : [{ kind: "session_input", sessionId: event.sessionId }];
  const acts: LinearPathAct[] = [];
  const closed = parseLinearIssueClosed(event);
  if (closed)
    acts.push({
      kind: "close",
      issueId: closed.issueId,
      outcome: closed.stateType === "completed" ? "completed" : "cancelled",
    });
  if (event.source === "webhook") {
    const changed = issueChangeId(event.payload);
    if (changed !== null) acts.push({ kind: "change", issueId: changed });
  }
  return acts;
}

/**
 * What the plugin path would do, from the provider's webhook result. The watch runs the provider
 * without a session mirror, so prompts and stops are read from the built-in path's event: with a
 * mirror, the provider hands every prompted session delivery to it.
 */
export function pluginActs(
  result: IssueWebhookResult,
  event: AcceptedLinearEvent,
): LinearPathAct[] {
  if (!result.verified) return [{ kind: "refused", reason: result.reason }];
  const acts: LinearPathAct[] = [];
  for (const item of result.events) {
    if (item.event === "start_requested")
      acts.push({ kind: "start", issueId: item.externalId, key: item.eventId });
    else if (item.event === "issue_closed")
      acts.push({
        kind: "close",
        issueId: item.externalId,
        outcome: item.outcome ?? "completed",
      });
    else if (item.event === "issue_changed")
      acts.push({ kind: "change", issueId: item.externalId });
  }
  if (event.action === "prompted" && event.sessionId !== null)
    acts.push({ kind: "session_input", sessionId: event.sessionId });
  return acts;
}

/** Compares the two paths' acts as unordered lists. Any refusal matches any other refusal. */
export function compareLinearPaths(
  builtin: readonly LinearPathAct[],
  plugin: readonly LinearPathAct[],
): LinearPathComparison {
  const remaining = new Map<string, LinearPathAct[]>();
  for (const act of plugin) {
    const key = canonical(act);
    remaining.set(key, [...(remaining.get(key) ?? []), act]);
  }
  const onlyBuiltin: LinearPathAct[] = [];
  for (const act of builtin) {
    const same = remaining.get(canonical(act));
    if (same && same.length > 0) same.shift();
    else onlyBuiltin.push(act);
  }
  const onlyPlugin = [...remaining.values()].flat();
  const differences = [
    ...onlyBuiltin.map((act) => `The old path ${done(act)}; the plugin path would not.`),
    ...onlyPlugin.map((act) => `The plugin path would have ${done(act)}; the old path did not.`),
  ];
  return { builtin, plugin, matches: differences.length === 0, differences };
}

function canonical(act: LinearPathAct): string {
  switch (act.kind) {
    case "start":
      return `start|${act.issueId}|${act.key}`;
    case "close":
      return `close|${act.issueId}|${act.outcome}`;
    case "change":
      return `change|${act.issueId}`;
    case "session_input":
      return `session_input|${act.sessionId}`;
    case "refused":
      return "refused";
  }
}

function done(act: LinearPathAct): string {
  switch (act.kind) {
    case "start":
      return `started Paws work for issue ${act.issueId} (${act.key})`;
    case "close":
      return `closed the work for issue ${act.issueId} as ${act.outcome}`;
    case "change":
      return `treated issue ${act.issueId} as changed`;
    case "session_input":
      return `passed a prompt or stop to agent session ${act.sessionId}`;
    case "refused":
      return `refused the delivery (${act.reason})`;
  }
}

/** The issue id of a webhook Issue delivery the built-in handler reconciles, as it reads one. */
function issueChangeId(payload: string): string | null {
  const parsed = parsePayload(payload);
  if (parsed === null || parsed["type"] !== "Issue") return null;
  if (typeof parsed["organizationId"] !== "string") return null;
  const data = parsed["data"];
  if (!isRecord(data)) return null;
  const id = data["id"];
  return typeof id === "string" && id.trim() ? id : null;
}

function parsePayload(payload: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    journalCaught(error, "plugin-watch.parsePayload", null);
    return null;
  }
}
