import { journalCaught } from "../journal";
import type { AcpEvent, AcpEventOrigin } from "../acp";
import type { ActionDetails, ActivityKind, ProgressUpdate, SessionPlanStep } from "../linear";
import { scrubText } from "../closeout";

/** Backup post when a run has produced no Linear activity yet. */
export const FIRST_ACTIVITY_MS = 10_000;

/**
 * Keepalive cadence. Linear marks an agent session stale after 30 minutes
 * without an activity, so this stays under that window with room for delivery lag.
 */
export const KEEPALIVE_MS = 25 * 60 * 1000;

export const LINEAR_STALE_MS = 30 * 60 * 1000;

const ACTIVITY_PART_LENGTH = 3_500;
type AcpActivity = Omit<ProgressUpdate, "sessionId">;

/** The runner event an activity came from, and which part of it when the body is split. */
export type ActivityOrigin = AcpEventOrigin & { part: number };

export function shouldPostFirstActivity(alreadyPosted: boolean, elapsedMs: number): boolean {
  return !alreadyPosted && elapsedMs >= FIRST_ACTIVITY_MS;
}

export function shouldKeepAlive(sinceLastActivityMs: number): boolean {
  return sinceLastActivityMs >= KEEPALIVE_MS;
}

export function activityFromAcpEvent(event: AcpEvent): AcpActivity | null {
  switch (event.type) {
    case "progress":
      return clip(event.visible ? "action" : "thought", event.text);
    case "session_update":
      return null;
    case "permission":
      if (event.decision !== "deny") return null;
      return clip("action", event.title?.trim() || event.reason);
    case "ask_team":
      return null;
    default:
      return null;
  }
}

export function createAcpActivityReporter(
  emit: (activity: AcpActivity, origin?: ActivityOrigin) => void,
  onPlan?: (steps: readonly SessionPlanStep[]) => void,
  onTool?: (details: ActionDetails) => void,
): {
  onEvent(event: AcpEvent, origin?: AcpEventOrigin): void;
  flush(): void;
  resultBody(): string;
} {
  let pending = "";
  let resultBody = "";

  function post(activity: AcpActivity, origin?: AcpEventOrigin) {
    for (let start = 0; start === 0 || start < activity.body.length; start += ACTIVITY_PART_LENGTH)
      emit(
        { ...activity, body: activity.body.slice(start, start + ACTIVITY_PART_LENGTH) },
        origin && { ...origin, part: start / ACTIVITY_PART_LENGTH },
      );
  }

  function flush() {
    const body = pending.trim();
    pending = "";
    if (body !== "") resultBody = body;
  }

  return {
    onEvent(event, origin) {
      if (event.type === "progress" && event.messageChunk) return;
      if (event.type === "session_update") {
        const update = event.update;
        if (update.sessionUpdate === "plan") {
          onPlan?.(
            update.entries.map((entry) => ({
              content: entry.content,
              status: entry.status === "in_progress" ? "inProgress" : entry.status,
            })),
          );
          return;
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          if (update.kind !== "think" && update.kind !== "switch_mode") flush();
          const details = onTool && toolActionDetails(update);
          if (details) onTool?.(details);
          return;
        }
        if (update.sessionUpdate === "agent_thought_chunk") return;
        if (update.sessionUpdate === "agent_message_chunk") {
          pending += textOf(update.content);
          return;
        }
      }
      if (event.type === "prompt_complete") flush();
      const activity = activityFromAcpEvent(event);
      if (activity === null) return;
      flush();
      post(activity, origin);
    },
    flush,
    resultBody: () => resultBody,
  };
}

export const LIVE_LINE_MS = 30_000;

const PATH_ACTIONS: Record<string, string> = {
  read: "Reading",
  edit: "Editing",
  delete: "Deleting",
  move: "Moving",
};

const FIXED_ACTIONS: Record<string, ActionDetails> = {
  search: { action: "Searching", parameter: "the code" },
  execute: { action: "Running", parameter: "a command" },
  fetch: { action: "Reading", parameter: "a web page" },
};

function toolActionDetails(update: {
  kind?: string | null;
  locations?: readonly { path: string }[] | null;
}): ActionDetails | null {
  const kind = update.kind ?? "";
  const fixed = FIXED_ACTIONS[kind];
  if (fixed) return { ...fixed };
  const action = PATH_ACTIONS[kind];
  if (!action) return null;
  const path = update.locations?.[0]?.path ?? "";
  const parameter = path
    .split(/[\\/]+/)
    .filter(Boolean)
    .slice(-2)
    .join("/");
  return { action, parameter: parameter ? publicToolText(parameter) : "files" };
}

function textOf(content: { type: string; text?: string }): string {
  return content.type === "text" ? (content.text ?? "") : "";
}

function clip(kind: ActivityKind, body: string): AcpActivity | null {
  const clipped = body.trim();
  if (clipped === "") return null;
  return { kind, body: clipped };
}

export function publicToolText(value: unknown): string {
  const secrets = Object.entries(process.env).flatMap(([key, secret]) =>
    /API.?KEY|PASSWORD|SECRET|TOKEN|CREDENTIAL|PRIVATE.?KEY/i.test(key) && secret ? [secret] : [],
  );
  function text(content: string): string {
    return scrubText(content, secrets)
      .replace(
        /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
        "[redacted]",
      )
      .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, "$1 [redacted]")
      .replace(
        /\b([\w-]*(?:api[_-]?key|password|secret|token|authorization|cookie)[\w-]*["']?\s*[:=]\s*)(\[redacted\]|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
        (_match, prefix: string, credentialValue: string) =>
          `${prefix}${credentialValue.startsWith('"') ? '"[redacted]"' : credentialValue.startsWith("'") ? "'[redacted]'" : "[redacted]"}`,
      )
      .replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
        try {
          const url = new URL(raw);
          url.username = "";
          url.password = "";
          url.search = "";
          url.hash = "";
          return url.href;
        } catch (caughtError1) {
          journalCaught(caughtError1, "activity.text", null);
          return "[redacted URL]";
        }
      });
  }
  function clean(input: unknown, depth: number): unknown {
    if (typeof input === "string") return text(input);
    if (input === null || typeof input === "number" || typeof input === "boolean") return input;
    if (depth >= 32) return "[truncated]";
    if (Array.isArray(input)) return input.map((entry) => clean(entry, depth + 1));
    if (typeof input !== "object" || input === undefined) return "";
    return Object.fromEntries(
      Object.entries(input).flatMap(([key, entry]) => {
        if (/reasoning|thought|analysis/i.test(key)) return [];
        return [
          [
            text(key),
            /api.?key|password|secret|token|authorization|cookie|credential|private.?key/i.test(key)
              ? "[redacted]"
              : clean(entry, depth + 1),
          ],
        ];
      }),
    );
  }
  if (typeof value === "string" && /^[\s]*[[{]/.test(value)) {
    try {
      value = JSON.parse(value);
    } catch (caughtError2) {
      journalCaught(caughtError2, "activity.publicToolText.parse", null);
    }
  }
  const cleaned = clean(value, 0);
  return typeof cleaned === "string" ? cleaned : JSON.stringify(cleaned);
}
