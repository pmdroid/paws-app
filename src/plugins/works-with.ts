import { z } from "zod";
import type { JsonValue, PluginDefinition } from "./api";

export const BACKGROUND_HELPERS = "background-helpers";
export type WorksWith = NonNullable<PluginDefinition["worksWith"]>[number];

/* Security: The page shows these words as they are, so they hold no markup and no control characters. */
const words = (most: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(most)
    .regex(/^[^<>\p{Cc}]+$/u);
const plugin = z.string().regex(/^[a-z][a-z-]{0,63}:(?:1password|[a-z][a-z0-9-]{0,63})$/);
const values = z.record(z.string(), z.json());
const lines = z
  .array(
    z.strictObject({
      with: z.union([z.literal(BACKGROUND_HELPERS), plugin]),
      label: words(80),
      for: words(300),
      optional: z.literal(true).optional(),
      entry: z
        .strictObject({
          value: values.and(z.looseObject({ id: z.string().min(1).max(64) })),
          must: values.optional(),
        })
        .optional(),
    }),
  )
  .min(1)
  .max(12);

const SECRET =
  /(?:secret|password|passwd|token|credentials?|authorization|private_?key|api_?key|access_?key)$|^key$/i;

function secretField(value: JsonValue): string | undefined {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) return value.map(secretField).find((name) => name !== undefined);
  for (const [name, inner] of Object.entries(value)) {
    if (SECRET.test(name)) return name;
    const found = secretField(inner);
    if (found !== undefined) return found;
  }
  return;
}

/* Why: A plugin may name two entries for the same other plugin. */
export const workLineKey = ({ with: other, entry }: Pick<WorksWith, "with" | "entry">) =>
  entry ? `${other}#${entry.value.id}` : other;

/* Invariant: Null when the list is fine. The build, the install and the start all ask here. */
export function worksWithProblem(kind: PluginDefinition["kind"], list: unknown): string | null {
  if (list === undefined) return null;
  const parsed = lines.safeParse(list);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(({ path }) => path.join(".") || "list"))];
    return `Its worksWith is invalid: ${fields.join(", ")}.`;
  }
  const found = parsed.data as readonly WorksWith[];
  if (new Set(found.map(workLineKey)).size !== found.length)
    return "Its worksWith names something twice.";
  for (const line of found) {
    if (line.with === BACKGROUND_HELPERS && line.entry)
      return "Its worksWith can't have an entry for the background helpers.";
    // Why: An agent and its provider are installed together or not at all, so there is one way for them.
    if (kind === "agent-provider" && line.with.startsWith("inference-provider:"))
      return "An agent names its provider in its accounts, not in worksWith.";
    // Security: An admin types a key into the other plugin's own secret field.
    const secret = line.entry && secretField([line.entry.value, line.entry.must ?? null]);
    if (secret) return `Its worksWith has the field "${secret}". An entry can't hold a secret.`;
  }
  return null;
}
