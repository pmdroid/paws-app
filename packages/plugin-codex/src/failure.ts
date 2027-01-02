import {
  MONTHS,
  providerFailure,
  resetTime,
  usageLimit,
  type AgentError,
  type AgentFailure,
} from "../../../src/plugins/api";

// Why: The code that Codex's ACP adapter sends for a spent plan or budget, without naming which. ACP itself has no code for it.
const QUOTA_EXCEEDED = -32003;
const LIMIT = /hit\s+(?:your\s+|the\s+)?(?:usage\s+)?limit/i;
const SPEND_LIMIT = /\bspend\s+limit/i;
const AT_CAPACITY = /\bmodel is at capacity\b/;

type Named = AgentFailure["kind"] | "key_used_up";

/* Why: Codex's own names, in `data.codexErrorInfo`. A name that isn't here, such as "internalServerError", stays "unknown", so Paws tries again. */
const NAMED: Readonly<Record<string, Named>> = {
  usageLimitExceeded: "usage_limit",
  rateLimitExceeded: "usage_limit",
  apiKeySpendLimitExceeded: "key_used_up",
  projectSpendLimitExceeded: "key_used_up",
  organizationSpendLimitExceeded: "key_used_up",
  unauthorized: "signed_out",
  serverOverloaded: "provider",
  modelNotFound: "model_missing",
  contextWindowExceeded: "context_too_long",
  cyberPolicy: "refusal",
  misalignmentPolicyViolation: "refusal",
};
const STATUS: Readonly<Record<number, Named>> = {
  401: "signed_out",
  403: "provider",
  429: "usage_limit",
  529: "provider",
};

function namedFailure(info: unknown): Named | null {
  if (typeof info === "string") return Object.hasOwn(NAMED, info) ? NAMED[info]! : null;
  if (typeof info !== "object" || info === null) return null;
  // Why: A failed connection has the name of its step as the only key, with the HTTP status in it.
  for (const step of Object.values(info) as ({ httpStatusCode?: unknown } | null)[])
    if (typeof step?.httpStatusCode === "number") return STATUS[step.httpStatusCode] ?? null;
  return null;
}

export function codexFailure({ code, data, message, now }: AgentError): AgentFailure {
  const said = SPEND_LIMIT.test(message) ? "key_used_up" : providerFailure(message);
  const kind =
    code === QUOTA_EXCEEDED
      ? "usage_limit"
      : (namedFailure(data.codexErrorInfo) ??
        (LIMIT.test(message) ? "usage_limit" : AT_CAPACITY.test(message) ? "provider" : said));
  if (kind !== "usage_limit" && kind !== "key_used_up") return { kind };
  const reported = typeof data.resetsAt === "string" ? Date.parse(data.resetsAt) : NaN;
  return usageLimit(
    Number.isSafeInteger(reported) && reported >= now
      ? reported
      : (resetTime(message, now) ?? localRetryAt(message, now)),
    kind === "key_used_up" || said === "key_used_up",
  );
}

/* Why: Codex writes "try again at 6:35 PM" or "at Nov 11th, 2026 6:35 AM" in the time zone of its own machine, which is the runner's. */
function localRetryAt(text: string, now: number): number | null {
  const match =
    /try\s+again\s+at\s+(?:([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})\s+)?(\d{1,2}):(\d{2})\s*(am|pm)\b/i.exec(
      text,
    );
  if (!match || Number(match[4]) > 12) return null;
  const month = match[1] ? MONTHS.indexOf(match[1].toLowerCase()) : null;
  if (month === -1) return null;
  const hour = (Number(match[4]) % 12) + (match[6]!.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(match[5]);
  const today = new Date(now);
  const candidates =
    month === null
      ? [0, 1].map((day) =>
          new Date(
            today.getFullYear(),
            today.getMonth(),
            today.getDate() + day,
            hour,
            minute,
          ).getTime(),
        )
      : [new Date(Number(match[3]), month, Number(match[2]), hour, minute).getTime()];
  return candidates.find((at) => at >= now) ?? null;
}
