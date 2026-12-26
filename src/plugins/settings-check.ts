import { z } from "zod";

const slotId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const text = z.string().trim().min(1);
const scope = z.enum(["installation", "workspace"]);
const unique = (entries: readonly { id: string }[]) =>
  new Set(entries.map(({ id }) => id)).size === entries.length;

const declaration = z
  .object({
    schemaVersion: z.number().int().positive(),
    scope,
    restartRequired: z.boolean().optional(),
    schema: z.looseObject({
      type: z.literal("object"),
      properties: z.record(slotId, z.unknown()).optional(),
    }),
    defaults: z.record(z.string(), z.unknown()).optional(),
    repoOverrideKeys: z.array(z.string()).optional(),
    secrets: z
      .array(
        z.object({
          id: slotId,
          credentialKind: text,
          label: text,
          help: z.string().optional(),
        }),
      )
      .refine(unique)
      .optional(),
    fields: z
      .array(
        z.object({
          id: slotId,
          label: text.optional(),
          help: z.string().optional(),
          scope: scope.optional(),
        }),
      )
      .refine(unique)
      .optional(),
  })
  .refine(({ schema, defaults, repoOverrideKeys, secrets, fields, scope: whole }) => {
    const known = (key: string) => Object.hasOwn(schema.properties ?? {}, key);
    return (
      [
        ...Object.keys(defaults ?? {}),
        ...(repoOverrideKeys ?? []),
        ...(fields ?? []).map(({ id }) => id),
      ].every(known) &&
      // Security: A credential is never an ordinary setting, and a repository never changes what the whole installation uses.
      !(secrets ?? []).some(({ id }) => known(id)) &&
      !(repoOverrideKeys ?? []).some(
        (key) => (fields?.find(({ id }) => id === key)?.scope ?? whole) === "installation",
      )
    );
  });

export function validSettings(value: unknown): boolean {
  return declaration.safeParse(value).success;
}
