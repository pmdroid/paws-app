/* Why: A cursor names its tool and place, so one tool never continues another's list. */
export function encodeCursor(tool: string, offset: number): string {
  return Buffer.from(JSON.stringify({ t: tool, o: offset })).toString("base64url");
}

export function decodeCursor(tool: string, cursor: string | undefined): number | null {
  if (cursor === undefined) return 0;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { t, o } = value as { t?: unknown; o?: unknown };
    if (t !== tool || typeof o !== "number" || !Number.isSafeInteger(o) || o < 0) return null;
    return o;
  } catch {
    return null;
  }
}
