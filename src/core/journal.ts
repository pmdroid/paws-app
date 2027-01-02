import { errorSummary, postgresReason } from "./error-summary";

export type JournalLevel = "debug" | "info" | "warning" | "error";
type JournalSink = (line: string, level: JournalLevel) => void;

let sink: JournalSink = (line) => console.error(line);
let workingOn = (): string | undefined => undefined;

export function journal(line: string, level: JournalLevel = "info"): void {
  sink(redactTokens(line), level);
}

export function setJournalSink(
  next: (line: string, level: JournalLevel, previous: JournalSink) => void,
): () => void {
  const previous = sink;
  sink = (line, level) => next(line, level, previous);
  return () => {
    sink = previous;
  };
}

export function setJournalItemSource(next: () => string | undefined): void {
  workingOn = next;
}

// Why: Closeout's own code knows the check, and only the job it runs in knows the work item.
export type JournalCheck = { readonly check: string | undefined };

export function journalCaught(
  error: unknown,
  operation: string,
  about: string | JournalCheck | null | undefined = null,
  expected?: string,
  write: (line: string) => void = journal,
): void {
  const message = caughtMessage(error);
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (expected === "optional file may be absent" && code !== "ENOENT" && code !== "ENOTDIR")
    expected = undefined;
  if (
    expected === "process may be absent or inaccessible" &&
    !["ENOENT", "ENOTDIR", "ESRCH", "EACCES", "EPERM"].includes(String(code))
  )
    expected = undefined;
  if (expected === "path may already exist" && code !== "EEXIST") expected = undefined;
  if (
    expected === "process may have exited" &&
    !["ESRCH", "ENOENT", "ENOTDIR"].includes(String(code))
  )
    expected = undefined;
  if (
    expected === "cancellation may interrupt work" &&
    !(error instanceof Error && error.name === "AbortError") &&
    code !== "ABORT_ERR"
  )
    expected = undefined;
  if (expected === "prerequisite may be absent" && code !== "ENOENT") expected = undefined;
  const item = typeof about === "string" ? about : (workingOn() ?? "none");
  const check = typeof about === "object" ? about?.check : undefined;
  const line = `catch item=${oneLine(item)}${check === undefined ? "" : ` check=${oneLine(check)}`} operation=${oneLine(operation)}${expected ? ` expected=${oneLine(expected)}` : ""}${typeof code === "string" ? ` code=${oneLine(code)}` : ""} error=${message}`;
  // Why: Another writer can be console.error, which would print the level too.
  if (write === journal) journal(line, expected ? "debug" : "error");
  else write(line);
}

// Security: Every caught message passes here before it is logged, so secrets are removed in one place.
function caughtMessage(error: unknown): string {
  const reason = postgresReason(error);
  let message = reason ? `${errorSummary(error)} ${reason}` : errorSummary(error);
  if (
    error instanceof SyntaxError ||
    (error instanceof Error && error.cause instanceof SyntaxError)
  )
    message = message.replace(/"[^"\n]*"/g, '"[redacted input]"');
  if (typeof process !== "undefined") {
    for (const [key, secret] of Object.entries(process.env))
      if (/KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL/i.test(key) && secret && secret.length >= 8)
        message = message.replaceAll(secret, "[redacted]");
  }
  return oneLine(message);
}

export function journalReason(error: unknown): string {
  return caughtMessage(error).slice(0, 600);
}

const TOKENS = /github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+|lin_api_[A-Za-z0-9]+/g;

function redactTokens(line: string): string {
  return line.replace(TOKENS, "[redacted token]");
}

function oneLine(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted key]",
    )
    .replace(TOKENS, "[redacted token]")
    .replace(/\b(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[redacted]@")
    .replace(
      /([?&](?:token|key|secret|signature|password|credential|access_token)=)[^\s&#]+/gi,
      "$1[redacted]",
    )

    .replace(/[\s\S]/gu, (char) =>
      char.charCodeAt(0) < 32 ||
      char.charCodeAt(0) === 127 ||
      char === "\u2028" ||
      char === "\u2029"
        ? " "
        : char,
    )
    .slice(0, 1_000);
}

export function journalRejection<E, T>(
  operation: string,
  handler: (error: E) => T,
  itemId: string | null | undefined = null,
): (error: E) => T {
  return (error) => {
    journalCaught(error, operation, itemId);
    return handler(error);
  };
}

export function journalItemId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("itemId" in payload)) return null;
  return typeof payload.itemId === "string" ? payload.itemId : null;
}
