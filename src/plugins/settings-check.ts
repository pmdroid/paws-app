import { z } from "zod";

const slotId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const text = z.string().trim().min(1);
const scope = z.enum(["installation", "workspace"]);
const label = text.max(80);
const OTHERS = ["member", "repository"];
const unique = (entries: readonly { id: string }[]) =>
  new Set(entries.map(({ id }) => id)).size === entries.length;

const entryList = z.object({
  type: z.literal("array"),
  items: z.object({
    type: z.literal("object"),
    properties: z.object({ id: z.object({ type: z.literal("string") }) }),
    required: z.array(z.string()).refine((names) => names.includes("id")),
  }),
});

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
          input: z.enum(["line", "text", "file"]).optional(),
          per: slotId.optional(),
          address: slotId.optional(),
        }),
      )
      .refine(unique)
      .optional(),
    fields: z
      .array(
        z
          .object({
            id: slotId,
            label: text.optional(),
            help: z.string().optional(),
            scope: z.enum([...scope.options, "member", "repository"]).optional(),
            workspaceDefault: z.boolean().optional(),
          })
          .refine((field) => !field.workspaceDefault || OTHERS.includes(field.scope ?? "")),
      )
      .refine(unique)
      .optional(),
    actions: z
      .array(
        z
          .object({
            id: slotId,
            label,
            kind: z.enum(["check", "connect", "run"]),
            scope: z.enum(["workspace", "member"]).optional(),
            confirm: text.max(400).optional(),
            adminOnly: z.boolean().optional(),
            when: z.enum(["connected", "disconnected"]).optional(),
          })
          .refine((action) => action.scope !== "member" || action.adminOnly !== true),
      )
      .max(16)
      .refine(unique)
      .optional(),
    presets: z
      .array(
        z.object({
          id: slotId,
          label,
          help: z.string().optional(),
          values: z.record(z.string(), z.unknown()),
        }),
      )
      .max(32)
      .refine(unique)
      .optional(),
    links: z
      .array(z.object({ label, url: z.string() }))
      .max(16)
      .optional(),
    copy: z
      .array(z.object({ id: z.enum(["webhook-url", "callback-url"]), label }))
      .refine(unique)
      .optional(),
  })
  .refine(({ schema, defaults, repoOverrideKeys, secrets, fields, presets, scope: whole }) => {
    const known = (key: string) => Object.hasOwn(schema.properties ?? {}, key);
    const field = (key: string) => fields?.find(({ id }) => id === key);
    const others = (key: string) => OTHERS.includes(field(key)?.scope ?? "");
    const lists = new Set((secrets ?? []).flatMap(({ per }) => per ?? []));
    return (
      [
        ...Object.keys(defaults ?? {}),
        ...(repoOverrideKeys ?? []),
        ...(fields ?? []).map(({ id }) => id),
      ].every(known) &&
      // Invariant: A preset fills the workspace's form, so it has nothing that this form doesn't hold.
      (presets ?? [])
        .flatMap(({ values }) => Object.keys(values))
        .every((key) => known(key) && (!others(key) || field(key)?.workspaceDefault === true)) &&
      // Security: A credential is never an ordinary setting. A repository's file never changes what the whole installation uses, nor what is saved in Paws for one person or repository.
      !(secrets ?? []).some(({ id }) => known(id)) &&
      (secrets ?? []).every(({ address }) => address === undefined || known(address)) &&
      // Invariant: The entries of one list are what Paws gives the plugin one by one.
      lists.size < 2 &&
      [...lists].every(
        (key) => entryList.safeParse(schema.properties?.[key]).success && !others(key),
      ) &&
      !(repoOverrideKeys ?? []).some(
        (key) => (field(key)?.scope ?? whole) === "installation" || others(key),
      )
    );
  });

export function validSettings(value: unknown): boolean {
  return declaration.safeParse(value).success;
}
