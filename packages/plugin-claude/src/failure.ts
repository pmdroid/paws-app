import {
  MONTHS,
  providerFailure,
  resetTime,
  usageLimit,
  type AgentError,
  type AgentFailure,
} from "../../../src/plugins/api";

// Why: The code that Claude's ACP adapter sends for a spent plan. ACP itself has no code for it.
const QUOTA_EXCEEDED = -32003;
const SIGNED_OUT = /(?:Not logged in|Invalid API key) · Please run \/login/;
const LIMIT =
  /hit\s+(?:your\s+|the\s+)?(?:(?:usage|rate|quota|session|weekly|daily|monthly|\d+-hour)\s+)?limit|(?:weekly|daily|monthly|session|\d+-hour)\s+limit\s+reached/i;
const MODEL_MISSING = /issue with the selected model/i;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/* Why: What the adapter and the CLI behind it call each failure, in `data.errorKind`. A failure of Anthropic's servers has no kind here, so Paws tries again. */
function namedFailure({ data, message }: AgentError): AgentFailure["kind"] | "key_used_up" | null {
  switch (data.errorKind) {
    case "rate_limit":
      return "usage_limit";
    case "billing_error":
    case "account_on_hold":
      return "key_used_up";
    case "authentication_failed":
      // Why: Claude Code names a refusal by a firewall or a gateway the same way, and a new sign-in doesn't help there.
      return /\b403\b/.test(message) && !/\brevoked\b/i.test(message) ? "provider" : "signed_out";
    case "oauth_org_not_allowed":
      return "signed_out";
    case "verification_required":
    case "cloud_credential_error":
    case "overloaded":
      return "provider";
    case "model_not_found":
      return "model_missing";
    default:
      return null;
  }
}

export function claudeFailure(error: AgentError): AgentFailure {
  const { code, data, message, now } = error;
  const said = providerFailure(message);
  const kind =
    code === QUOTA_EXCEEDED
      ? "usage_limit"
      : (namedFailure(error) ??
        (SIGNED_OUT.test(message)
          ? "signed_out"
          : LIMIT.test(message)
            ? "usage_limit"
            : MODEL_MISSING.test(message)
              ? "model_missing"
              : said));
  if (kind !== "usage_limit" && kind !== "key_used_up") return { kind };
  return usageLimit(
    reportedReset(data, now) ?? resetTime(message, now) ?? clockReset(message, now),
    kind === "key_used_up" || said === "key_used_up",
  );
}

function reportedReset(data: AgentError["data"], now: number): number | null {
  const limit = record(data.rateLimit);
  const at =
    typeof data.resetsAt === "string"
      ? Date.parse(data.resetsAt)
      : limit?.status === "rejected" && typeof limit.resetsAt === "number"
        ? limit.resetsAt * 1000
        : NaN;
  return Number.isSafeInteger(at) && at >= now ? at : null;
}

/* Why: "resets 4am (UTC)" or "resets Nov 2, 9:15pm (Europe/Berlin)", a clock time in the named zone. */
function clockReset(text: string, now: number): number | null {
  const match =
    /resets\s+(?:([a-z]{3})\s+(\d{1,2}),\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(
      text,
    );
  if (!match || Number(match[3]) > 12) return null;
  const month = match[1] ? MONTHS.indexOf(match[1].toLowerCase()) : null;
  if (month === -1) return null;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: match[6]!.trim(),
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    return null;
  }
  const wall = (at: number) => {
    const parts = Object.fromEntries(
      format.formatToParts(at).map((part) => [part.type, Number(part.value)]),
    );
    return Date.UTC(
      parts.year!,
      parts.month! - 1,
      parts.day!,
      parts.hour!,
      parts.minute!,
      parts.second!,
    );
  };
  const today = new Date(wall(now));
  const hour = (Number(match[3]) % 12) + (match[5]!.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(match[4] ?? 0);
  const candidates =
    month === null
      ? [0, 1].map((day) =>
          Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day),
        )
      : [0, 1]
          .map((year) => Date.UTC(today.getUTCFullYear() + year, month, Number(match[2])))
          .filter((date) => new Date(date).getUTCDate() === Number(match[2]));
  for (const date of candidates) {
    const local = date + hour * 3_600_000 + minute * 60_000;
    const at = local - (wall(local) - local);
    if (at >= now) return at;
  }
  return null;
}
