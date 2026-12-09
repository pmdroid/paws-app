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
