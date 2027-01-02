import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createOwnExtensions } from "../src/extensions/own";
import { createPluginPackages, shownPlugins, startInstalledPlugins } from "../src/plugin-packages";
import { partsOf } from "../src/plugin-packages/shown";
import {
  extensionPartsProblem,
  extensionShapeProblem,
  partsOfExtension,
} from "../src/plugin-packages/extension-parts";
import { parsePluginManifest } from "../src/plugin-packages/manifest";
import type { Extension, Need, PluginSettingsDeclaration } from "../src/plugins";
import {
  approved,
  contract,
  Message,
  one,
  step,
  trigger,
  type WorkflowKit,
} from "../src/plugins/api";
import { deploysPlugin, examplePlugin, WATCH } from "./workflow-plugins";
import plugin from "./fixtures/plugin-notes/src/index";
import { installNotes, notesPlugin } from "./notes-plugin";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture() {
  const { db, close } = await tempStore();
  const folder = mkdtempSync(join(tmpdir(), "paws-parts-"));
  cleanups.push(close, () => rmSync(folder, { recursive: true, force: true }));
  return { db, start: () => startInstalledPlugins({ store: db, folder, off: false }) };
}

test("the manifest names every part, and only then does the extension start", async () => {
  const { manifest, code } = await notesPlugin();
  expect(manifest).toMatchObject({
    needs: ["data", "issues", "tools.write"],
    events: ["branch.checked", "review.completed"],
    agent: {
      tools: [{ name: "find_note" }, { name: "file_note", changes: true }],
      skills: [{ name: "file-notes", files: [{ path: "SKILL.md" }, { path: "examples/good.md" }] }],
    },
    data: [{ name: "notes", version: 1, keepDays: 180 }],
    page: {
      title: "Notes",
      buttons: [{ id: "close", when: { status: "open" } }, { id: "reopen" }],
    },
  });

  const { db, start } = await fixture();
  await installNotes(db);
  expect(partsOf(parsePluginManifest(new TextEncoder().encode(JSON.stringify(manifest))))).toEqual({
    check: false,
    programs: [],
    requests: false,
    events: ["branch.checked", "review.completed"],
    tools: [
      { name: "find_note", changes: false },
      { name: "file_note", changes: true },
    ],
    skills: ["file-notes"],
    data: ["notes"],
    page: "Notes",
    request: false,
    signals: false,
    servers: false,
    triggers: [],
    steps: [],
  });
  const installed = await start();
  const listed = await createPluginPackages({ store: db, registry: {} as never }).list();
  expect(shownPlugins(installed, listed).plugins).toMatchObject([
    { id: "extension:notes", changingTools: ["file_note"] },
  ]);
  expect(installed.stages).toEqual([]);
  expect(installed.ownExtensions).toMatchObject([
    { package: "@acme/paws-notes", label: "Notes", build: manifest.sha256 },
  ]);

  const quiet = await fixture();
  const { tools, skills } = manifest.agent as { tools: object[]; skills: object[] };
  await storePlugin(
    quiet.db,
    {
      ...manifest,
      needs: ["data", "issues"],
      agent: { tools: tools.slice(0, 1), skills },
    } as never,
    code,
  );
  const refused = await quiet.start();
  expect(refused.ownExtensions).toEqual([]);
  expect(refused.starts.get("@acme/paws-notes")?.[0]?.problem).toBe(
    "The plugin's code and its manifest differ in: needs.",
  );
});

test("an extension gets the parts that it declared and nothing else", async () => {
  const { db, start } = await fixture();
  await installNotes(db);
  const [notes] = (await start()).ownExtensions!;
  const own = createOwnExtensions(db, "unused", () => [notes!]);
  const place = { repository: "acme/app" };
  const call = { workspaceId: "w", place, values: {}, signal: AbortSignal.timeout(1_000) };
  const without = {
    ...notes!,
    extension: {
      ...notes!.extension,
      definition: { ...notes!.extension.definition, needs: ["issues" as const] },
    },
  };
  const paws = own.pawsOf(without, call, []);
  expect(Object.keys(paws).sort()).toEqual(["issues", "now", "secret", "settings", "signal"]);
  const issue = { key: "a", itemId: "i", title: "A", body: "" };
  expect(await paws.issues.create(issue)).toMatchObject({ kind: "refused", why: "no_tracker" });
  expect(await paws.secret("token")).toBeNull();
});

const parts = () => partsOfExtension(plugin());
const problem = (
  change: object,
  needs = ["data", "issues", "tools.write"],
  check = false,
  programs = 0,
  settings?: PluginSettingsDeclaration,
) => extensionPartsProblem("notes", needs, check, programs, settings, { ...parts(), ...change });

test("parts that don't fit together are refused at the install", () => {
  const { page, agent, data } = parts();
  expect(problem({})).toBeNull();
  for (const [change, needs, says] of [
    [{}, ["data", "tools.write", "shell"], "This one asks for shell."],
    [{}, ["data", "data", "tools.write"], "each once"],
    [{}, ["data", "issues", "tools.write", "requests"], "needs requests and has that function"],
    [{ requests: true }, ["data", "issues", "tools.write"], "both or neither"],
    [{}, ["data"], "needs tools.write"],
    [{}, ["tools.write"], "lists its collections"],
    [{}, ["data", "tools.write", "browser"], "Only a check can use"],
    [{ page: { ...page!, shows: "other" } }, undefined, 'shows "other"'],
    [{ page: { ...page!, columns: ["title", "secret"] } }, undefined, 'for "secret"'],
    [{ page: { ...page!, filters: ["title"] } }, undefined, 'not by "title"'],
    [{ page: { ...page!, sort: { by: "gone", order: "up" } } }, undefined, 'for "gone"'],
    [
      { page: { ...page!, buttons: [{ id: "go", label: "Go", when: { gone: 1 } }] } },
      undefined,
      'asks for "gone"',
    ],
    [{ data: [{ ...data![0]!, schema: { type: "string" } }] }, undefined, "strict object"],
    [
      { agent: { ...agent!, tools: [{ ...agent!.tools[1]!, name: "a".repeat(37) }] } },
      undefined,
      "longer than 40",
    ],
  ] as const)
    expect(problem(change, needs && [...needs])).toContain(says);
  const none = { events: undefined, agent: undefined, data: undefined, page: undefined };
  expect(extensionPartsProblem("notes", [], false, 0, undefined, none)).toContain(
    "at least one part",
  );
});

const NEEDS = ["data", "issues", "tools.write"];
const fields = (...ids: string[]): PluginSettingsDeclaration => ({
  ...{ schemaVersion: 1, scope: "workspace" },
  schema: {
    type: "object",
    properties: Object.fromEntries(ids.map((id) => [id, { type: "string" }])),
  },
});

test("a plugin that reports work has the workspace's settings for it", () => {
  const needs = [...NEEDS, "signals"];
  const all = fields("start", "start_as", "max_per_day");
  const event = { repositoryEvent: "nightly" };
  expect(problem({ details: true, ...event }, needs, false, 0, all)).toBeNull();
  for (const settings of [
    undefined,
    fields("start", "start_as"),
    { ...all, scope: "installation" as const },
  ])
    expect(problem({}, needs, false, 0, settings)).toContain("start, start_as and max_per_day");
  expect(problem({ details: true })).toContain("can have details");
  expect(problem(event)).toContain("can have a repositoryEvent");
  expect(problem({ ...event, events: ["review.completed"] }, needs, false, 0, all)).toContain(
    "can have a repositoryEvent",
  );
});

test("a plugin with servers has one list of them, with a secret for each", () => {
  const servers = { agent: { ...parts().agent!, servers: true } };
  const key = (id: string, per?: string) => ({ id, label: "Key", ...(per ? { per } : {}) });
  const settings = (...secrets: object[]) =>
    ({ ...fields("servers", "others"), secrets }) as PluginSettingsDeclaration;
  expect(problem(servers, NEEDS, false, 0, settings(key("a", "servers")))).toBeNull();
  for (const wrong of [
    undefined,
    settings(),
    settings(key("a")),
    settings(key("a", "servers"), key("b", "others")),
    settings(key("a", "servers"), key("b")),
  ])
    expect(problem(servers, NEEDS, false, 0, wrong)).toContain("a secret for each entry of it");
});

test("a check lists its programs exactly when it needs programs", () => {
  const needs = ["data", "issues", "tools.write"];
  const both = "needs programs and lists them under tools, both or neither";
  expect(problem({}, [...needs, "programs"], true, 1)).toBeNull();
  expect(problem({}, [...needs, "programs"], true, 0)).toContain(both);
  expect(problem({}, needs, true, 1)).toContain(both);
  expect(problem({}, [...needs, "programs"], false, 1)).toContain("Only a check can use");
});

test("a manifest with a broken part is refused", async () => {
  const { manifest } = await notesPlugin();
  const { page, agent } = parts();
  const skill = agent!.skills[0]!;
  const file = skill.files[0]!;
  const read = (change: object) => () =>
    parsePluginManifest(Buffer.from(JSON.stringify({ ...manifest, ...change })));
  expect(read({})).not.toThrow();
  const skills = (...files: object[]) => ({
    agent: { ...agent!, skills: [{ ...skill, files: [file, ...files] }] },
  });
  for (const change of [
    { events: ["branch.deleted"] },
    { page: { ...page!, icon: "rocket" } },
    { page: { ...page!, columns: Array.from({ length: 9 }, (_, at) => `c${at}`) } },
    { data: [{ name: "Notes", version: 1, schema: {} }] },
    { agent: { ...agent!, skills: [{ ...skill, files: skill.files.slice(1) }] } },
    skills({ ...file, path: "../outside.md" }),
    skills({ ...file, path: "/etc/passwd" }),
    skills({ ...file, path: "a\\b.md" }),
    skills({ ...file, path: "big.md", size: 1024 * 1024 }),
    skills({ ...file, path: ".GIT/config" }),
    skills({ ...file, path: "Guide" }, { ...file, path: "guide/more.md" }),
    { surprise: true },
    ...["Nightly", "a.b", "", null].map((repositoryEvent) => ({ repositoryEvent })),
  ])
    expect(read(change)).toThrow();
});

test("a part that Paws doesn't run is refused", () => {
  const whole = plugin() as unknown as Record<string, unknown>;
  const agent = whole.agent as { tools: Record<string, object> };
  expect(extensionShapeProblem(whole)).toBeNull();
  for (const [change, says] of [
    [{ timers: {} }, "can't hold timers"],
    [{ definition: { ...(whole.definition as object), label: "x" } }, "can't hold label"],
    [{ check: { run() {} } }, "needs a configSchema"],
    [{ requests: {} }, "Its requests isn't a function"],
    [{ on: { "branch.deleted": () => {} } }, 'no event "branch.deleted"'],
    [{ agent: { ...agent, hooks: {} } }, "can't hold hooks"],
    [
      { agent: { tools: { find: { ...agent.tools.find_note, access: "write" } } } },
      "can't hold access",
    ],
    [{ agent: { skills: { one: { "SKILL.md": 1 } } } }, 'The skill "one"'],
    [{ data: [{ ...(whole.data as Extension["data"])![0], value: {} }] }, "Use collection()"],
    [{ page: { ...(whole.page as object), buttons: { go: { label: "Go" } } } }, "no function run"],
  ] as const)
    expect(extensionShapeProblem({ ...whole, ...change })).toContain(says);
});

test("only a step with code of its own has minutes, and at most a day of them", () => {
  const shape = (minutes: unknown, way: object = { run: async () => ({ gives: 1 }) }) => {
    const made = { title: "T", takes: {}, gives: contract("odd/it@1", z.unknown()), ...way };
    return extensionShapeProblem({
      ...(examplePlugin("odd", {}) as object),
      workflows: { steps: { it: { ...made, minutes } } },
    });
  };
  for (const minutes of [undefined, 1, 60, 1440]) expect(shape(minutes)).toBeNull();
  for (const minutes of [0, -1, 1.5, 1441, "60", Infinity])
    expect(shape(minutes)).toContain("a whole number from 1 to 1440");
  expect(shape(5, { agent: () => ({}) })).toContain("has no run, so it can't have minutes");
});

test("only Paws gives what a person approved or what passed Closeout", () => {
  const refused = (name: string, where: "steps" | "triggers" = "steps") => {
    const gives = contract(name as `${string}@1`, z.unknown());
    const made =
      where === "steps" ? step([], { ...giving, gives }) : trigger({ title: "T", gives });
    const given = partsOfExtension(examplePlugin("odd", { [where]: { it: made } }));
    return extensionPartsProblem(
      "odd",
      where === "steps" ? [] : ["workflows"],
      false,
      0,
      undefined,
      given,
    );
  };
  const giving = { title: "T", takes: {}, run: async () => ({ gives: 1 }) };
  for (const name of [
    "approved proposal@1",
    "handed work@1",
    "passed change@1",
    "passed pull@1",
    "merged@1",
  ])
    for (const where of ["steps", "triggers"] as const)
      expect(refused(name, where)).toBe(`Only Paws itself can give ${name}, not "it".`);
  for (const name of ["evidence@1", "unmerged@1"])
    expect([refused(name), refused(name, "triggers")]).toEqual([null, null]);
});

test("a plugin needs exactly the parts that its steps read, and can't read the model of a file", () => {
  const made = (needs: readonly Need[], settings?: z.ZodObject) =>
    partsOfExtension(
      examplePlugin("odd", {
        steps: {
          it: step(needs, {
            ...{ title: "T", takes: {}, gives: Message, ...(settings ? { settings } : {}) },
            run: async () => ({ gives: { title: "", text: "" } }),
          }),
        },
      }),
    );
  const refused = (needs: string[], given: ReturnType<typeof made>) =>
    extensionPartsProblem("odd", needs, false, 0, undefined, given);
  for (const need of ["change", "helper"] as const) {
    expect(refused([need], made([need]))).toBeNull();
    expect(refused([], made([need]))).toContain("needs exactly what its workflow steps read");
    expect(refused([need], made([]))).toContain("needs exactly what its workflow steps read");
  }
  for (const name of ["provider", "model", "effort"])
    expect(refused([], made([], z.strictObject({ [name]: z.string() })))).toBe(
      `Only Paws itself reads the setting ${name}, so "it" can't have it.`,
    );
  expect(refused([], made([], z.strictObject({ models: z.string() })))).toBeNull();
});

test("a step that changes something outside takes something approved", () => {
  const post = (takes: NonNullable<WorkflowKit["steps"]>[string]["takes"]) =>
    extensionPartsProblem(
      ...(["odd", [], false, 0, undefined] as const),
      partsOfExtension(
        examplePlugin("odd", {
          steps: {
            post: step([], {
              ...{ title: "T", takes, gives: Message, outside: true },
              run: async () => ({ gives: { title: "", text: "" } }),
            }),
          },
        }),
      ),
    );
  expect(post({ it: one(Message) })).toContain('The step "post" changes something outside of Paws');
  expect(post({ it: one(approved(Message)) })).toBeNull();
});

test("the manifest holds what a step can say, and Paws refuses wrong words in it", async () => {
  const given = partsOfExtension(deploysPlugin(async () => ({ text: "", things: [] })));
  const refusal = (change: object = {}) => {
    const [watch] = given.workflows!.steps;
    const steps = [{ ...watch!, ...change }];
    return extensionPartsProblem(...(["deploys", [], false, 0, undefined] as const), {
      ...given,
      workflows: { triggers: [], steps },
    });
  };
  expect(given.workflows!.steps[0]!.states).toEqual(WATCH as never);
  expect(refusal()).toBeNull();
  const says = (line: object) => refusal({ states: { one: { means: "working", ...line } } });
  expect(says({ line: "It said {text}", facts: { text: "text" } })).toBe(
    'The step "watch" can\'t be added: the line of its state "one" can\'t show {text}, because it is a "text".',
  );
  expect(says({ line: "On {host}", outside: "On {host}", facts: { host: "name" } })).toContain(
    'the outside line of its state "one" can\'t show {host}',
  );
  expect(says({ line: "On {host}" })).toContain("isn't one of its facts");
  expect(refusal({ title: "Watch @here" })).toContain("has to be plain text");
  expect(refusal({ states: { ask: { means: "person", line: "Ask", who: "team" } } })).toContain(
    "asks a person",
  );

  const { manifest } = await notesPlugin();
  const read = (states: object) => () =>
    parsePluginManifest(
      Buffer.from(
        JSON.stringify({
          ...manifest,
          workflows: { triggers: [], steps: [{ ...given.workflows!.steps[0]!, states }] },
        }),
      ),
    );
  expect(read(WATCH)).not.toThrow();
  for (const state of [
    { means: "passed", line: "Passed" },
    { means: "problem", line: "No", who: "boss" },
    { means: "working", line: "On {host}", facts: { host: "secret" } },
    { means: "working", line: "x".repeat(121) },
  ])
    expect(read({ state })).toThrow();
  const shown = partsOf(read(WATCH)())!.steps[0]!;
  expect(shown.states.map(({ name, outside }) => [name, outside])).toEqual([
    ["queued", "The deploy has not started yet"],
    ["rolling", "{ready} of {all} servers are updated"],
    ["live", "All {all} servers are updated"],
    ["refused", "The deploy server refused the key"],
  ]);
  expect(shown.states[1]!.facts).toContainEqual({ name: "host", kind: "name" });
});
