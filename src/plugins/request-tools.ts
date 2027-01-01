import { z } from "zod";

const Entry = z.looseObject({ type: z.unknown().optional(), tools: z.unknown().optional() });

/* Security: The types of all tools that a request brings, also of tools inside a group and of those in an earlier
 * tool search, which a model can use too. It walks a list of its own, because a request can nest without a limit.
 */
export function requestToolTypes(body: Readonly<Record<string, unknown>>): string[] {
  const types: string[] = [];
  const left: unknown[] = [body.tools, body.input];
  while (left.length > 0) {
    const entries = left.pop();
    if (!Array.isArray(entries)) continue;
    for (const value of entries) {
      const entry = Entry.safeParse(value).data;
      if (!entry) continue;
      if (typeof entry.type === "string") types.push(entry.type);
      left.push(entry.tools);
    }
  }
  return types;
}
