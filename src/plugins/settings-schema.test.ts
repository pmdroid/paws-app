import { expect, test } from "bun:test";
import { z } from "zod";
import {
  createPluginRegistry,
  definePlugin,
  PLUGIN_API_VERSION,
  secretSlots,
  settingEntries,
  validSettings,
  type PluginSettingsDeclaration,
} from ".";
import { optionsSchema, pluginSettings } from "./settings-schema";

const named = { title: "Named" };
const form = (values: z.ZodObject, secrets?: z.ZodObject) =>
  pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets });
const one = (field: z.ZodType) => form(z.strictObject({ sample: field }));
const registry = (
  settings: PluginSettingsDeclaration,
  kind: "extension" | "secrets-provider" = "extension",
) =>
  createPluginRegistry([
    {
      definition: definePlugin({
        kind,
        name: "sample",
        apiVersion: PLUGIN_API_VERSION,
        implementationVersion: "1.0.0",
        needs: [],
        settings,
      }),
    },
  ]);

test("a Zod form becomes the plain declaration that Paws reads", () => {
  const values = z.strictObject({
    updates: z
      .union([
        z.literal("quiet").meta({ title: "Quiet", description: "Only questions." }),
        z.literal("all").meta({ title: "All" }),
      ])
      .default("quiet")
      .meta({ title: "Updates", description: "How much Paws posts.", repoOverride: true }),
    perDay: z.int().min(1).max(20).optional().meta({ title: "Per day", scope: "installation" }),
    least: z.int().min(1).optional().meta({ title: "At least" }),
    team: z
      .string()
      .regex(/^[a-z]+$/)
      .max(9)
      .meta({ title: "Team" }),
    names: z.array(z.string()).max(3).optional().meta({ title: "Names", uniqueItems: true }),
  });
  const secrets = z.strictObject({
    token: z
      .string()
      .meta({ title: "Token", description: "From Acme.", credentialKind: "acme-token" }),
  });
  const settings = form(values, secrets);
  expect(settings).toEqual({
    schemaVersion: 1,
    scope: "workspace",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["team"],
      properties: {
        updates: {
          title: "Updates",
          description: "How much Paws posts.",
          oneOf: [
            { const: "quiet", title: "Quiet", description: "Only questions." },
            { const: "all", title: "All" },
          ],
        },
        perDay: { title: "Per day", type: "integer", minimum: 1, maximum: 20 },
        least: { title: "At least", type: "integer", minimum: 1 },
        team: { title: "Team", type: "string", pattern: "^[a-z]+$", maxLength: 9 },
        names: {
          title: "Names",
          type: "array",
          maxItems: 3,
          uniqueItems: true,
          items: { type: "string" },
        },
      },
    },
    defaults: { updates: "quiet" },
    repoOverrideKeys: ["updates"],
    secrets: [{ id: "token", credentialKind: "acme-token", label: "Token", help: "From Acme." }],
    fields: [
      { id: "updates", label: "Updates", help: "How much Paws posts." },
      { id: "perDay", label: "Per day", scope: "installation" },
      { id: "least", label: "At least" },
      { id: "team", label: "Team" },
      { id: "names", label: "Names" },
    ],
  });
  expect(structuredClone(settings)).toEqual(settings);
  const plugins = registry(settings);
  const accepts = (input: unknown) => plugins.validateConfig("extension:sample", input);
  expect(accepts({ team: "core", updates: "all", perDay: 20, names: ["a", "b"] })).toBe(true);
  for (const wrong of [
    {},
    { team: "Core" },
    { team: "core", updates: "loud" },
    { team: "core", perDay: 21 },
    { team: "core", names: ["a", "a"] },
    { team: "core", other: 1 },
  ])
    expect(accepts(wrong), JSON.stringify(wrong)).toBe(false);
});

test("a member scope with a default of the workspace reaches Paws, which takes it", () => {
  const settings = one(z.string().meta({ ...named, scope: "member", workspaceDefault: true }));
  expect(settings.fields as unknown).toEqual([
    { id: "sample", label: "Named", scope: "member", workspaceDefault: true },
  ]);
  expect(() => registry(settings)).not.toThrow();
});

test("a secret says how it is entered, and the other parts of the page stay as given", () => {
  const parts = {
    actions: [{ id: "test", label: "Test", kind: "check" }],
    presets: [{ id: "one", label: "One", values: {} }],
    links: [{ label: "Open", url: "https://sample.example/" }],
    copy: [{ id: "webhook-url", label: "Webhook address" }],
  } as const;
  const page = (input: string) =>
    pluginSettings({
      schemaVersion: 1,
      scope: "workspace",
      values: z.strictObject({}),
      secrets: z.strictObject({
        key: z.string().meta({ ...named, credentialKind: "pem", input }),
      }),
      ...parts,
    });
  expect(page("text")).toMatchObject({ ...parts, secrets: [{ id: "key", input: "text" }] });
  expect(() => page("voice")).toThrow('a secret has no input "voice"');
});

test("the options of a check keep their defaults in the schema", () => {
  const options = z.strictObject({ mode: z.enum(["a", "b"]).default("a").meta(named) });
  expect(optionsSchema(options)).toEqual({
    type: "object",
    additionalProperties: false,
    properties: { mode: { title: "Named", type: "string", enum: ["a", "b"], default: "a" } },
  });
  expect(() => optionsSchema(z.object({}))).toThrow("the whole form: use z.strictObject()");
  expect(() =>
    optionsSchema(z.strictObject({ mode: z.string().meta({ ...named, scope: "workspace" }) })),
  ).toThrow('"mode": Paws doesn\'t know "scope"');
});

const REFUSED: Record<string, [z.ZodType, string]> = {
  ".refine()": [z.string().refine(() => true), ".refine()"],
  ".superRefine()": [z.string().superRefine(() => {}), ".refine()"],
  ".refine() after .optional()": [
    z
      .string()
      .optional()
      .refine(() => true),
    ".refine()",
  ],
  ".trim()": [z.string().trim(), ".trim()"],
  ".toLowerCase()": [z.string().toLowerCase(), ".trim() and other changes"],
  ".transform()": [z.string().transform(Number), ".transform()"],
  ".pipe()": [z.string().pipe(z.string()), ".pipe()"],
  "z.preprocess()": [z.preprocess(String, z.string()), ".pipe()"],
  "z.stringbool()": [z.stringbool(), "z.stringbool()"],
  ".catch()": [z.string().catch("a"), ".catch()"],
  "z.coerce": [z.coerce.number(), "z.coerce"],
  "z.date()": [z.date(), "no dates"],
  "z.url()": [z.url(), "format url"],
  "z.email()": [z.email(), "format email"],
  "z.string().url()": [z.string().url(), "format url"],
  "z.iso.date()": [z.iso.date(), "format date"],
  "z.int32()": [z.int32(), "format int32"],
  "a pattern with flags": [z.string().regex(/^a$/i), "/i would be lost"],
  "a pattern that AJV can't read": [z.string().regex(/^[\w-.]$/), "flag u"],
  "z.object()": [z.object({}), "z.strictObject()"],
  "z.looseObject()": [z.looseObject({}), "z.strictObject()"],
  "z.looseRecord()": [z.looseRecord(z.string(), z.string()), "z.record()"],
  ".nullable()": [z.string().nullable(), "Zod type nullable"],
  "z.any()": [z.any(), "Zod type any"],
  "z.bigint()": [z.bigint(), "Zod type bigint"],
  "a literal that JSON lacks": [z.literal(1n), "no such value"],
  ".prefault()": [z.string().prefault("a"), "Zod type prefault"],
};

for (const [part, [field, message]] of Object.entries(REFUSED))
  test(`${part} is refused with the name of the setting`, () => {
    const say = (at: string) => new RegExp(`^Plugin settings, "${RegExp.escape(at)}": .*`);
    expect(() => one(field.meta(named))).toThrow(say("sample"));
    expect(() => one(field.meta(named))).toThrow(message);
    const row = z.strictObject({ deep: field.meta(named) });
    expect(() => one(z.array(row).meta(named))).toThrow(say("sample[].deep"));
    expect(() => one(z.record(z.string(), field).meta(named))).toThrow(say("sample.*"));
    expect(() => optionsSchema(z.strictObject({ sample: field.meta(named) }))).toThrow(message);
  });

test("titles, IDs and unknown words in .meta() are refused with the name of the setting", () => {
  const cases: [() => unknown, string][] = [
    [() => one(z.string()), '"sample": give it a title'],
    [() => one(z.string().meta({ title: " " })), '"sample": give it a title'],
    [
      () => one(z.array(z.strictObject({ deep: z.string() })).meta(named)),
      '"sample[].deep": give it a title',
    ],
    [
      () => one(z.union([z.literal("a"), z.literal("b")]).meta(named)),
      '"sample": give each choice a title',
    ],
    [() => one(z.string().meta({ ...named, id: "other" })), '"sample": .meta({ id })'],
    [() => one(z.array(z.string().meta({ id: "part" })).meta(named)), '"sample[]": .meta({ id })'],
    [() => one(z.string().meta({ ...named, help: "x" })), '"sample": Paws doesn\'t know "help"'],
    [() => one(z.string().meta({ ...named, uniqueItems: true })), '"uniqueItems"'],
    [() => one(z.string().meta({ ...named, scope: "team" })), '"sample": there is no scope "team"'],
  ];
  for (const [build, message] of cases) expect(build, message).toThrow(message);
});

test("a rule on the whole form is refused", () => {
  const values = z.strictObject({ sample: z.string().meta(named) });
  expect(() => form(values.refine(() => true))).toThrow("the whole form: JSON Schema has no match");
  expect(() => form(z.object({}))).toThrow("the whole form: use z.strictObject()");
});

test("a setting that contains itself is refused", () => {
  const node = z.strictObject({
    get child() {
      return node.optional().meta(named);
    },
  });
  expect(() => one(node.meta(named))).toThrow("can't contain itself");
});

test("a secret takes a title and a kind, and no rule that Paws would lose", () => {
  const secret = (type: z.ZodType) => () => form(z.strictObject({}), z.strictObject({ key: type }));
  const meta = { ...named, credentialKind: "acme-key" };
  expect(secret(z.string().meta(meta))().secrets).toEqual([
    { id: "key", credentialKind: "acme-key", label: "Named" },
  ]);
  for (const type of [z.string().min(8), z.string().regex(/^a/), z.string().optional(), z.int()])
    expect(secret(type.meta(meta))).toThrow('"key": a secret is a plain z.string()');
  expect(secret(z.email().meta(meta))).toThrow('"key": Paws doesn\'t check the format email');
  expect(secret(z.string().meta(named))).toThrow('"key": a secret needs a credentialKind');
  expect(secret(z.string().meta({ credentialKind: "acme-key" }))).toThrow('"key": give it a title');
  expect(() => form(z.strictObject({}), z.object({}))).toThrow('"secrets": use z.strictObject()');
});

test("a secret can belong to each entry of a list, and Paws takes it only for an extension", () => {
  const entry = z.strictObject({ id: z.string().meta(named), url: z.string().meta(named) });
  const settings = (list: z.ZodType, per: unknown = "servers", more: z.ZodRawShape = {}) =>
    form(
      z.strictObject({ servers: list.meta(named), others: z.array(entry).max(2).meta(named) }),
      z.strictObject({
        server: z.string().meta({ title: "API key", credentialKind: "acme-key", per }),
        ...more,
      }),
    );
  const declared = settings(z.array(entry).max(2));
  expect(declared.secrets).toEqual([
    { id: "server", credentialKind: "acme-key", label: "API key", per: "servers" },
  ]);
  const values = { servers: [{ id: "a", url: "https://a.example" }, { id: "b" }, { url: "c" }] };
  expect(settingEntries(declared, values)?.map(({ id }) => id)).toEqual(["a", "b"]);
  expect(settingEntries(declared)).toEqual([]);
  expect(settingEntries(one(z.string().meta(named)), values)).toBeNull();
  expect(secretSlots(declared, values)).toEqual([
    { id: "server-a", credentialKind: "acme-key", label: "a API key", entry: "a" },
    { id: "server-b", credentialKind: "acme-key", label: "b API key", entry: "b" },
  ]);

  expect(validSettings(declared)).toBe(true);
  expect(() => registry(declared)).not.toThrow();
  expect(() => registry(declared, "secrets-provider")).toThrow("isn't an extension");
  const other = z.string().meta({ ...named, credentialKind: "acme-key", per: "others" });
  for (const wrong of [
    settings(z.array(entry).max(2), "missing"),
    settings(z.string()),
    settings(z.array(z.string())),
    settings(z.array(z.strictObject({ url: z.string().meta(named) }))),
    settings(z.array(z.strictObject({ id: z.string().optional().meta(named) }))),
    settings(z.array(entry), "servers", { other }),
  ])
    expect(validSettings(wrong)).toBe(false);
  expect(() => settings(z.array(entry), 5)).toThrow('"server": per names the list');
});

test("a secret can name the setting with the address that it goes to", () => {
  const settings = (address: unknown) =>
    form(
      z.strictObject({ url: z.string().meta(named) }),
      z.strictObject({ key: z.string().meta({ ...named, credentialKind: "acme-key", address }) }),
    );
  const declared = settings("url");
  expect(declared.secrets).toMatchObject([{ id: "key", address: "url" }]);
  expect(validSettings(declared)).toBe(true);
  expect(validSettings(settings("missing"))).toBe(false);
  expect(() => settings(5)).toThrow('"key": address names the setting');
});
