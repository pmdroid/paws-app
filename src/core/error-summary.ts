const QUERY_PREFIX = "Failed query: ";

export function errorSummary(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const query = message.startsWith(QUERY_PREFIX)
    ? message
        .slice(QUERY_PREFIX.length)
        .split(/\s+params:/, 1)[0]
        ?.replace(/\s+/g, " ")
        .trim()
    : undefined;
  const preview = query === undefined ? "" : query.slice(0, 60) + (query.length > 60 ? "…" : "");
  const cause = error instanceof Error ? error.cause : undefined;
  if (!(cause instanceof Error)) return query === undefined ? message : QUERY_PREFIX + preview;

  const code = "code" in cause && typeof cause.code === "string" ? ` [code=${cause.code}]` : "";
  const summary = `${cause.name}: ${errorSummary(cause.message)}${code}`;
  return query === undefined ? summary : `${summary} (query: ${preview})`;
}

const SQLSTATE = /^(?:[0-5][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/;
const TRANSIENT_SQLSTATES = new Set(["40P01", "40001", "57P01", "57P02", "57P03"]);
const UNAVAILABLE_CLIENT_CODES = new Set([
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_IDLE_TIMEOUT",
]);

function postgresError(
  error: unknown,
): { code: string; constraint?: unknown; detail?: unknown } | null {
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const fields = current as { code?: unknown; errno?: unknown; cause?: unknown };
    const code = [fields.code, fields.errno].find(
      (value): value is string => typeof value === "string" && SQLSTATE.test(value),
    );
    if (code) return { ...(current as object), code };
    current = fields.cause;
  }
  return null;
}

export function isUniqueViolation(error: unknown): boolean {
  return postgresError(error)?.code === "23505";
}

export function postgresReason(error: unknown): string | null {
  const found = postgresError(error);
  if (!found) return null;
  const constraint =
    typeof found.constraint === "string" && found.constraint
      ? ` constraint=${found.constraint}`
      : "";
  const detail =
    typeof found.detail === "string" && found.detail ? ` detail=${found.detail.slice(0, 200)}` : "";
  return `pg=${found.code}${constraint}${detail}`;
}

export function isTransientDatabaseError(error: unknown): boolean {
  const code = postgresError(error)?.code;
  if (code !== undefined && (TRANSIENT_SQLSTATES.has(code) || code.startsWith("08"))) return true;
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth += 1) {
    const fields = current as { code?: unknown; cause?: unknown };
    if (typeof fields.code === "string" && UNAVAILABLE_CLIENT_CODES.has(fields.code)) return true;
    current = fields.cause;
  }
  return false;
}

export function withPostgresReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const text = message.startsWith(QUERY_PREFIX) ? message.split(/\s+params:/, 1)[0]! : message;
  const reason = postgresReason(error);
  return reason ? `${text} ${reason}` : text;
}
