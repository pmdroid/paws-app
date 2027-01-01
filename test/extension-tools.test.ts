import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { createFakeGitReader, useGitReader } from "../src/closeout-spec";
import { FakeClock } from "../src/core";
import {
  JobLoop,
  OutboxDispatcher,
  bindWorkItemRepository,
  getWorkItem,
  setPluginChangesSteps,
  setWorkspacePluginSwitchSteps,
  type WorkItemRecord,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { Orchestrator } from "../src/loop";
import type { RunAgentOptions } from "../src/acp";
import { createPluginPackages } from "../src/plugin-packages";
import type { Extension, JsonValue, ToolAnswer, ToolCall } from "../src/plugins";
import { collection, type Paws } from "../src/plugins/api";
import { admin, extensionSite, repositoryFile } from "./extension-site";
import { insertWorkItemSteps, insertWorkStartSteps } from "./pglite-fixtures";
import { savePluginValues, workspaceSettings } from "./plugin-values";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const input = {
  ...{ type: "object", properties: { finding: { type: "string" }, note: { type: "string" } } },
  ...{ required: ["finding"], additionalProperties: false },
};
type Call = (call: ToolCall) => Promise<ToolAnswer>;
const agent = (file: Call, read: Call = async () => "read"): Extension["agent"] => ({
  tools: {
    file_issue: { description: "File one.", input, changes: true, call: (_paws, c) => file(c) },
    find: { description: "Find one.", input, call: (_paws, c) => read(c) },
  },
});

async function setup() {
  const site = await extensionSite(cleanups);
  const { db, extensions } = site;
  await db.run((q) => insertWorkItemSteps(q, "one"));
  let revision = 0;
  const allow = async (changes: boolean, id = "extension:findings") => {
    const edit = { id, changes, expectedRevision: revision++ };
    expect(await db.transaction((q) => setPluginChangesSteps(q, admin, edit, 1))).toMatchObject({
      status: 200,
    });
  };
  const turn = async (
    plugins: string[] | undefined,
    more: Partial<Parameters<typeof extensions.forRun>[0]> = {},
  ) => {
    const { hostTools, extensionNotes, pluginSkills } = await extensions.forRun({
      ...{ workspaceId: "w", itemId: "one", runId: "run", repository: "acme/app" },
      ...{ role: "implementer", checks: false, file: repositoryFile(plugins) },
      skillNames: async () => new Set(["review"]),
      ...more,
    });
    return {
      tools: hostTools?.definitions.map(({ name }) => name) ?? [],
      notes: extensionNotes,
      skills: pluginSkills?.map(({ name }) => name) ?? [],
      pluginSkills,
      call: async (name: string, args: Record<string, JsonValue>) =>
        hostTools!.call(`findings__${name}`, args),
    };
  };
  return { ...site, allow, turn };
}

const both = ["findings__file_issue", "findings__find"];
const readOnly = ["findings__find"];

test("a tool that changes something needs the admin, the repository and the building agent", async () => {
  const { db, install, turn, allow } = await setup();
  const definition = await install("findings", {
    agent: agent(async () => "Filed"),
    settings: workspaceSettings({
      default_for_repositories: { type: "boolean" },
      roles: { type: "array" },
    }),
  });
  await savePluginValues(db, definition, "w", {
    default_for_repositories: true,
    roles: ["implementer", "reviewer"],
  });
  expect(await turn(["findings"])).toMatchObject({
    tools: readOnly,
    notes: ["Skipped findings: changes not allowed."],
  });
  await allow(true);
  const allowed = await turn(["findings"]);
  expect(allowed).toMatchObject({ tools: both, notes: [] });
  expect(await allowed.call("file_issue", { finding: "a" })).toEqual({
    text: "Filed",
    isError: false,
  });
  expect(await turn(undefined)).toMatchObject({
    tools: readOnly,
    notes: ["Skipped findings: not named by repository."],
  });
  expect(await turn(["findings"], { role: "reviewer" })).toMatchObject({
    tools: readOnly,
    notes: ["Skipped findings: wrong role."],
  });
  expect(await turn([])).toMatchObject({ tools: [], notes: [] });
  expect((await turn(["findings", "gone"])).notes).toEqual(["Skipped gone: not installed."]);
});

test("each condition is checked again on every call", async () => {
  const { db, install, running, build, turn, allow } = await setup();
  const filed: string[] = [];
  const parts = {
    agent: agent(async ({ args }) => {
      filed.push(String(args.finding));
      return "ok";
    }),
  };
  await install("findings", parts);
  await allow(true);
  let plugins = ["findings"];
  const { call } = await turn(plugins, { readFile: async () => repositoryFile(plugins) });
  let next = 0;
  const file = async () => (await call("file_issue", { finding: `f${next++}` })).text;
  expect(await file()).toBe("ok");
  await allow(false);
  expect(await file()).toBe("Refused: changes not allowed.");
  expect((await call("find", { finding: "a" })).text).toBe("read");
  await allow(true);
  plugins = ["other"];
  expect(await file()).toBe("Refused: not named by repository.");
  plugins = ["findings"];
  expect(await file()).toBe("ok");
  const off = (enabled: boolean, expectedRevision: number) =>
    db.transaction((q) =>
      setWorkspacePluginSwitchSteps(
        q,
        admin,
        { id: "extension:findings", enabled, expectedRevision },
        1,
      ),
    );
  await off(false, 3);
  expect(await file()).toBe("Refused: not enabled.");
  await off(true, 4);
  running[0] = build("findings", parts, "2.0.0").made;
  expect(await file()).toBe("Refused: plugin updated during this turn.");
  running.splice(0);
  expect(await file()).toBe("Refused: not running.");
  expect((await turn(plugins)).notes).toEqual(["Skipped findings: not running."]);
  expect(filed).toEqual(["f0", "f3"]);
});

test("the same call acts once, and one that broke off stays uncertain", async () => {
  const { install, turn, allow } = await setup();
  const keys: string[] = [];
  let hold: Promise<unknown> | undefined;
  await install("findings", {
    agent: agent(async ({ key, args }) => {
      keys.push(key);
      await hold;
      if (args.finding === "broken") throw new Error("The tracker went away");
      return { text: `Filed ${String(args.finding)}`, isError: args.finding === "bad" };
    }),
  });
  await allow(true);
  const { call } = await turn(["findings"]);
  const gate = Promise.withResolvers<void>();
  hold = gate.promise;
  const first = call("file_issue", { finding: "a", note: "n" });
  const second = await call("file_issue", { note: "n", finding: "a" }).then((answer) => {
    gate.resolve();
    return answer;
  });
  expect(second.isError).toBe(true);
  expect(second.text).toContain("Uncertain");
  expect(await first).toEqual({ text: "Filed a", isError: false });
  const later = await turn(["findings"]);
  expect(await later.call("file_issue", { finding: "a", note: "n" })).toEqual(await first);
  expect(keys).toHaveLength(1);
  expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);

  for (let i = 0; i < 2; i++) {
    expect((await call("file_issue", { finding: "broken" })).text).toContain("Uncertain");
    expect(await call("file_issue", { finding: "bad" })).toEqual({
      text: "Filed bad",
      isError: true,
    });
  }
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
  expect((await call("file_issue", { finding: 7 })).text).toContain("don't fit");
  expect(keys).toHaveLength(3);
});

test("a tool that doesn't say that it changes something can only read", async () => {
  const { install, turn, allow } = await setup();
  const notes = collection({
    name: "notes",
    version: 1,
    value: z.strictObject({ text: z.string() }),
  });
  const needs = ["data", "issues"] as const;
  type NotesPaws = Paws<typeof needs>;
  const does: Record<string, (paws: NotesPaws) => Promise<unknown>> = {
    add: (paws) => paws.data.add(notes, "a", { text: "A" }),
    change: (paws) => paws.data.change(notes, "a", 1, { text: "B" }),
    remove: (paws) => paws.data.remove(notes, "a", 1),
    list: async (paws) => (await paws.data.list(notes)).rows.length,
    get: async (paws) => (await paws.data.get(notes, "a"))?.value.text ?? "none",
    create: (paws) => paws.issues.create({ key: "a", itemId: "one", title: "A", body: "A" }),
  };
  const call = async (paws: unknown, { args }: ToolCall) =>
    JSON.stringify(await does[String(args.finding)]!(paws as NotesPaws));
  await install("findings", {
    ...{ needs, data: [notes] },
    agent: {
      tools: {
        find: { description: "Find one.", input, call },
        file_issue: { description: "File one.", input, changes: true, call },
      },
    },
  });
  await allow(true);
  const agentTurn = await turn(["findings"]);
  const find = async (finding: string) => (await agentTurn.call("find", { finding })).text;
  for (const write of ["add", "change", "remove", "create"])
    expect(await find(write)).toBe("The tool failed.");
  expect(await find("list")).toBe("0");
  expect((await agentTurn.call("file_issue", { finding: "add" })).text).toContain("saved");
  expect(await find("get")).toBe('"A"');
});

test("another package under the same plugin ID gets no answers of the old one", async () => {
  const { install, running, turn, allow } = await setup();
  const keys: string[] = [];
  const parts = {
    agent: agent(async ({ key }) => {
      keys.push(key);
      return `Call ${keys.length}\0`;
    }),
  };
  await install("findings", parts);
  await allow(true);
  const file = async () => (await turn(["findings"])).call("file_issue", { finding: "a" });
  expect((await file()).text).toBe("Call 1");
  expect((await file()).text).toBe("Call 1");
  running[0] = { ...running[0]!, package: "@other/findings" };
  expect((await file()).text).toBe("Call 2");
  expect(new Set(keys).size).toBe(2);
});

test("a slow tool ends after 20 seconds, a long answer says that it was cut, and the log holds no content", async () => {
  const { install, turn, allow } = await setup();
  const clock = new AbortController();
  const logged: string[] = [];
  cleanups.push(setJournalSink((line) => logged.push(line)));
  const slow: Call = async ({ args }) => {
    if (args.finding !== "slow") return "é".repeat(10_000) + " token=abcdef";
    clock.abort();
    return new Promise(() => undefined);
  };
  await install("findings", { agent: agent(slow, slow) });
  await allow(true);
  const { call } = await turn(["findings"]);
  for (const tool of ["file_issue", "find"]) {
    const { text } = await call(tool, { finding: "Private words" });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16_384);
    expect(text).toEndWith("[Paws cut this answer because it was too long.]");
  }
  const limit = spyOn(AbortSignal, "timeout").mockReturnValue(clock.signal);
  cleanups.push(() => limit.mockRestore());
  expect((await call("file_issue", { finding: "slow" })).text).toContain("Uncertain");
  expect(limit).toHaveBeenCalledWith(20_000);
  const lines = logged.join("\n");
  expect(lines).toMatch(/agent_tool findings__file_issue item=one ms=\d+ bytes=\d+ ok/);
  expect(lines).not.toContain("Private words");
});

test("a plugin that is installed again may change nothing until an admin allows it again", async () => {
  const { db, install, turn, allow, build, running } = await setup();
  const parts = { agent: agent(async () => "Filed") };
  await install("findings", parts);
  await install("other", parts);
  await allow(true);
  await allow(true, "extension:other");
  await createPluginPackages({ store: db, registry: {} as never }).remove(admin, "@acme/findings");
  await build("findings", parts).store(5);
  expect(running).toHaveLength(2);
  const { tools } = await turn(["findings", "other"]);
  expect(tools).toEqual(["findings__find", "other__file_issue", "other__find"]);
});

test("only the building agent gets a plugin's skills, and the repository's skill wins", async () => {
  const { install, turn, running } = await setup();
  const triage = { "SKILL.md": "Triage", "examples/good.md": "Good" };
  await install("findings", { agent: { skills: { triage, keep: "Keep notes" } } });
  await install("findings-triage", { agent: { skills: { now: "Now" } } });
  const chosen = ["findings", "findings-triage"];
  const names = ["findings-triage", "findings-keep", "findings-triage-now"];
  const all = await turn(chosen);
  expect(all).toMatchObject({ skills: names, notes: [] });
  expect(all.pluginSkills).toContainEqual({ name: "findings-triage", files: triage });
  expect(all.pluginSkills).toContainEqual({
    name: "findings-keep",
    files: { "SKILL.md": "Keep notes" },
  });
  expect(await turn(chosen, { role: "reviewer" })).toMatchObject({ skills: [], notes: [] });
  expect(await turn(chosen, { checks: true })).toMatchObject({ skills: [] });
  expect(await turn(["findings"])).toMatchObject({ skills: names.slice(0, 2) });
  expect(
    await turn(chosen, { skillNames: async () => new Set(["findings-triage"]) }),
  ).toMatchObject({
    skills: names.slice(1),
    notes: ["Skipped findings-triage: repository has its own."],
  });
  expect(
    await turn(chosen, { skillNames: () => Promise.reject(new Error("GitHub is down")) }),
  ).toMatchObject({ skills: [], notes: ["Skipped plugin skills: repository unreadable."] });
  running.shift();
  expect(await turn(chosen)).toMatchObject({ skills: names.slice(2) });
});

test("a skill of a plugin that is off or shares its name with another one is left out", async () => {
  const { db, install, turn } = await setup();
  await install("a-b", { agent: { skills: { c: "One" } } });
  await install("a", { agent: { skills: { "b-c": "Two" } } });
  expect(await turn(["a-b", "a"])).toMatchObject({
    pluginSkills: [{ name: "a-b-c", files: { "SKILL.md": "One" } }],
    notes: ["Skipped a-b-c: another plugin has this name."],
  });
  const off = { id: "extension:a-b", enabled: false, expectedRevision: 0 };
  await db.transaction((q) => setWorkspacePluginSwitchSteps(q, admin, off, 1));
  expect(await turn(["a-b", "a"])).toMatchObject({
    pluginSkills: [{ name: "a-b-c", files: { "SKILL.md": "Two" } }],
    notes: ["Skipped a-b: not enabled."],
  });
});

test("a coding turn gets the tools and skills of the plugins that main names, and other turns none", async () => {
  const { db, dir, extensions, install, allow } = await setup();
  await install("findings", {
    agent: { ...agent(async () => "Filed"), skills: { triage: "Triage", keep: "Keep" } },
  });
  await allow(true);
  await db.run((q) => insertWorkStartSteps(q, "one", { workspaceId: "w", userId: "ada" }));
  const repository = { owner: "acme", repo: "app", remoteUrl: "https://example.test/acme/app" };
  await bindWorkItemRepository(db, "one", repository);
  useGitReader(createFakeGitReader({ ".claude/skills/findings-keep/SKILL.md": "Its own" }));
  cleanups.push(() => useGitReader(null));
  const clock = new FakeClock(1_000);
  let plugins = ["findings"];
  const orchestrator = new Orchestrator({
    ...{ store: db, clock, pawsRoot: dir, repositories: [repository], extensions },
    readRepositoryConfig: async () => repositoryFile(plugins),
    jobs: new JobLoop(db, clock),
    outbox: new OutboxDispatcher(db, clock),
  });
  cleanups.push(() => orchestrator.shutdown());
  const item = (await getWorkItem(db, "one"))!;
  type Inputs = (item: WorkItemRecord, input: Partial<RunAgentOptions>) => Promise<RunAgentOptions>;
  const inputs = (more: Partial<RunAgentOptions> = {}) =>
    (orchestrator as unknown as { trustedRunInputs: Inputs }).trustedRunInputs(item, {
      ...{ role: "implementer", runId: "run", worktreePath: dir, ...more },
    });
  const coding = await inputs();
  const own = coding.hostTools!.definitions.filter(({ name }) => name.startsWith("findings__"));
  expect(own.map(({ name }) => name)).toEqual(both);
  expect(coding.pluginSkills?.map(({ name }) => name)).toEqual(["findings-triage"]);
  expect(coding.extensionNotes).toEqual(["Skipped findings-keep: repository has its own."]);
  plugins = [];
  expect((await coding.hostTools!.call("findings__file_issue", { finding: "a" })).text).toBe(
    "Refused: not named by repository.",
  );
  plugins = ["findings"];
  for (const other of [{ role: "reviewer" }, { readOnly: true }] as const)
    expect(await inputs(other)).not.toHaveProperty("pluginSkills");
});
