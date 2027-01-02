import type { AgentFailure } from "./agent-runner-api";

/* Why: What an inference provider's message means. An agent passes such a message on as it came, whichever agent it is, so the agents' plugins share these words. */
const KEY_USED_UP =
  /credit\s+balance\s+is\s+too\s+low|insufficient[\s_]+(?:quota|credits?|funds|balance)|used\s+all\s+(?:available\s+)?credits|requires\s+more\s+credits|exceeded\s+your\s+current\s+quota|spending\s+limit/i;
const LIMIT =
  /(?:quota|usage|rate|request|token)[\s_]*limit(?:\s+(?:has been|was|is))?\s*(?:exceeded|reached|exhausted)|(?:exceeded|reached|exhausted)\s+(?:your\s+)?(?:quota|usage|rate|request|token)\s*limit|(?:exceeded|reached)\s+(?:your\s+|its\s+)?(?:current\s+)?quota|quota[\s_]+(?:exceeded|exhausted)|(?:HTTP|status(?:\s+code)?)\s*:?\s*429/i;
const RESTRICTED =
  /(?:not\s+(?:available|supported)|unavailable)\s+in\s+your\s+(?:country|region|location|territory)|unsupported[\s_]+(?:country|region|territory)|overloaded[ _]error|(?:api|service|servers?)\s+(?:is\s+|are\s+)?(?:currently\s+|temporarily\s+)?overloaded|(?:HTTP|status(?:\s+code)?)\s*:?\s*529\b/i;
const MODEL_MISSING =
  /\bmodel\b[^\n]{0,80}?(?:not\s+found|does\s+not\s+exist|is\s+not\s+supported|not\s+available\s+(?:for|to|on)\s+(?:your|this)|unsupported)|(?:invalid|unknown|unsupported)\s+model\b|(?:do(?:es)?\s+not|don't)\s+have\s+access\s+to\s+(?:the\s+)?model/i;
const CONTEXT_TOO_LONG =
  /context_length_exceeded|maximum\s+context\s+length|exceeds\s+the\s+context\s+window|prompt\s+is\s+too\s+long/i;

const LONGEST = 16_384;

export type ProviderFailure =
  | "key_used_up"
  | Exclude<AgentFailure["kind"], "signed_out" | "refusal">;

export function providerFailure(message: string): ProviderFailure {
  const text = message.slice(0, LONGEST);
  if (KEY_USED_UP.test(text)) return "key_used_up";
  if (LIMIT.test(text)) return "usage_limit";
  if (RESTRICTED.test(text)) return "provider";
  if (MODEL_MISSING.test(text)) return "model_missing";
  if (CONTEXT_TOO_LONG.test(text)) return "context_too_long";
  return "unknown";
}

/* Invariant: A limit that ends by itself is never a used-up key. */
export function usageLimit(resetsAt: number | null, keyUsedUp = false): AgentFailure {
  if (resetsAt !== null) return { kind: "usage_limit", resetsAt };
  return { kind: "usage_limit", ...(keyUsedUp ? { keyUsedUp: true as const } : {}) };
}

const SECONDS: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };

/* Why: When a limit ends, as a provider writes it: a Retry-After line, a full date or a length of time. */
export function resetTime(message: string, now: number): number | null {
  const text = message.slice(0, LONGEST);
  const ahead = (at: number) => (Number.isSafeInteger(at) && at >= now ? at : null);
  const retry = /retry-after\s*:\s*([^\r\n]+)/i.exec(text)?.[1]?.trim();
  if (retry) {
    const at = ahead(/^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry));
    if (at !== null) return at;
  }
  const date =
    /(?:resets?|available|retry)[^\n]{0,40}?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))/i.exec(
      text,
    )?.[1];
  const dated = date ? ahead(Date.parse(date)) : null;
  if (dated !== null) return dated;
  const wait =
    /(?:resets?\s+in|try\s+again\s+in|retry\s+in|wait)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|minutes?|seconds?|[dhms])\s*)+)/i.exec(
      text,
    )?.[1];
  if (!wait) return null;
  const seconds = [
    ...wait.matchAll(/(\d+(?:\.\d+)?)\s*(days?|hours?|minutes?|seconds?|[dhms])/gi),
  ].reduce((sum, part) => sum + Number(part[1]) * SECONDS[part[2]![0]!.toLowerCase()]!, 0);
  return ahead(now + Math.round(seconds * 1000));
}

export const MONTHS = [
  ...["jan", "feb", "mar", "apr", "may", "jun"],
  ...["jul", "aug", "sep", "oct", "nov", "dec"],
];
