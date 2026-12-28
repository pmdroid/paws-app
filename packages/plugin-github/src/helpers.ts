import {
  isCodeHostError,
  type AppBotIdentity,
  type CommitBot,
  type MemberGitHubIdentity,
} from "../../../src/plugins/api";

export function githubHttpsUrl(owner: string, repo: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error("owner and repo must be url-safe names");
  }
  return `https://github.com/${owner}/${repo}.git`;
}

function isIssueKey(key: string): boolean {
  return (
    typeof key === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(key) &&
    !key.includes("..") &&
    !key.endsWith(".") &&
    !key.toLowerCase().endsWith(".lock")
  );
}

function isClosingLine(line: string): boolean {
  return (
    typeof line === "string" &&
    line.length <= 512 &&
    line.trim().length > 0 &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(line)
  );
}

export function branchForIssue(issue: string): string {
  if (!isIssueKey(issue)) throw new Error(`invalid issue key: ${issue}`);
  return `paws/${issue}`;
}

export function publishedPullRequestBody(input: {
  issue: string;
  closes?: boolean | string;
  description?: string;
  evidence: string;
}): string {
  const body = (
    input.description ? `${input.description.trim()}\n\n${input.evidence}` : input.evidence
  ).trim();
  if (input.closes === false) return body === "" ? "" : `${body}\n`;
  if (typeof input.closes !== "string" && !isIssueKey(input.issue))
    throw new Error(`invalid issue key: ${input.issue}`);
  const line = typeof input.closes === "string" ? input.closes : `Fixes ${input.issue}`;
  if (!isClosingLine(line)) throw new Error("Invalid issue closing line");
  return body === "" ? `${line}\n` : `${line}\n\n${body}\n`;
}

export function appCommitBot(bot: AppBotIdentity): CommitBot {
  if (
    !/^[1-9][0-9]*$/.test(bot.appId) ||
    !/^[a-z0-9-]+\[bot\]$/.test(bot.login) ||
    !Number.isSafeInteger(bot.id) ||
    bot.id <= 0
  )
    throw new Error("Invalid GitHub App bot identity");
  return {
    login: bot.login,
    name: "Paws",
    email: `${bot.id}+${bot.login}@users.noreply.github.com`,
  };
}

export function memberGitHubCommit(
  members: readonly MemberGitHubIdentity[],
  author: { id?: unknown } | null | undefined,
  committer: { id?: unknown; login?: unknown } | null | undefined,
  verified: boolean,
): boolean {
  const id = author?.id;
  if (typeof id !== "number" || !members.some((member) => member.id === id)) return false;
  return committer?.id === id || (committer?.login === "web-flow" && verified);
}

const LOG_TAIL_LINES = 60;
const LOG_TAIL_CHARS = 6000;
const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

function cleanLogLines(log: string): string[] {
  return log
    .replace(ANSI_COLOUR, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""))
    .filter((line) => !/^##\[(?:end)?group\]/.test(line));
}

export function logTail(log: string): string {
  const lines = cleanLogLines(log);
  const lastError = lines.findLastIndex((line) => line.startsWith("##[error]"));
  const kept = (lastError === -1 ? lines : lines.slice(0, lastError + 1)).slice(-LOG_TAIL_LINES);
  const tail = kept
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();
  return tail.length > LOG_TAIL_CHARS ? tail.slice(tail.length - LOG_TAIL_CHARS) : tail;
}

export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  map: (item: T) => Promise<R>,
) {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    for (let index = next++; index < items.length; index = next++)
      results[index] = await map(items[index]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

const TRANSIENT_GIT =
  /timed? ?out|operation too slow|connection (?:reset|refused|closed)|could not resolve host|temporary failure in name resolution|failed to connect to|remote end hung up unexpectedly|early eof|rpc failed; curl|gnutls|ssl_(?:read|connect|error)|returned error: 5\d\d|\bhttp\/?[\d.]* 5\d\d\b|internal server error|bad gateway|service unavailable|gateway timeout/i;

function isTransientGitError(stderr: string): boolean {
  return TRANSIENT_GIT.test(stderr);
}

export function rateLimitedBody(body: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof body === "string")
    return /\bRATE_?LIMITED\b|\bsecondary rate limit\b|\brate limit exceeded\b|\brate limited\b/i.test(
      body,
    );
  if (typeof body !== "object" || body === null) return false;
  if (Array.isArray(body)) return body.some((entry) => rateLimitedBody(entry, depth + 1));
  const { message, type, code, errors, extensions } = body as Record<string, unknown>;
  return [message, type, code, errors, extensions].some((value) =>
    rateLimitedBody(value, depth + 1),
  );
}

export function retryAfterMs(error: unknown): number | null {
  const retryAfter = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof retryAfter === "number" && Number.isSafeInteger(retryAfter) && retryAfter >= 0
    ? retryAfter
    : null;
}

export function isTransient(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 3) return false;
  if (isCodeHostError(error)) return error.code === "rate_limited" || error.code === "unavailable";
  const { name, code, status, stderr, message, cause } = error as Record<string, unknown>;
  if (typeof code === "string" && (TRANSIENT_CODES.has(code) || code === "ENOSPC")) return true;
  if (name === "TimeoutError" || name === "GitTransportError" || name === "HostDiskFullError")
    return true;
  if (typeof status === "number" && (status === 429 || (status >= 500 && status < 600)))
    return true;
  if (typeof stderr === "string" && isTransientGitError(stderr)) return true;
  if (message === "fetch failed" && cause === undefined) return true;
  return isTransient(cause, depth + 1);
}
