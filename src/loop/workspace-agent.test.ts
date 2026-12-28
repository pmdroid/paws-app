import { TEST_AGENTS } from "../../test/agent-facts";
import { agentsYaml } from "../../test/fixture-agents";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import * as records from "../db";
import { JOB_KIND } from "../core";
import { loadSettings, type AgentProfile, type AgentProfiles } from "../config";
import { parseRepositoryConfig, type RepositoryConfig } from "../repository-config";
import { tempHome } from "../../test/helpers";
import {
  itemRunnersSteps,
  placeAndReportIssueVmSteps,
  type IssueVmPlacementState,
} from "./issue-vm-placement";
import { queueWaitingFor } from "./queue-waiting-for";
import {
  agentUseSteps,
  itemAgentSteps,
  itemProfilesSteps,
  repositoryAgents,
} from "./workspace-agent";
import { inferenceModels, TEST_INFERENCE } from "../../test/inference-catalogue";
import { tempStore } from "../../test/pglite";
import { seed } from "../../test/pglite-fixtures";
import { workspaceWithRunners, NOW } from "../../test/runner-slot-fixture";

async function installed(...agents: string[]) {
  const { db, close } = await tempStore();
  const { workspace, queue } = await workspaceWithRunners(db);
  const broken = new Set<string>();
  const registry = (id: string) =>
    id === workspace.id
      ? agents.map((agent) => ({
          id: agent,
          label: agent,
          version: "1.0.0",
          program: broken.has(agent) ? null : undefined,
        }))
      : [];
  const store = records.postgresDb(
    db.orm,
    TEST_AGENTS,
    undefined,
    undefined,
    registry,
    TEST_INFERENCE,
  );
  const home = tempHome();
  return {
    store,
    home,
    agents,
    broken,
    workspaceId: workspace.id,
    queue: (id: string) => queue(id),
    profiles: (id: string, file?: RepositoryConfig, placing = false) =>
      store.transaction((q) => itemProfilesSteps(q, id, file, { placing })),
    async [Symbol.asyncDispose]() {
      rmSync(home, { recursive: true, force: true });
      await close();
    },
  };
}

const implementer: AgentProfile = { agent: "claude", model: "opus", effort: "high" };
const reviewer: AgentProfile = { agent: "codex", model: null };
const named: AgentProfiles = { implementer, reviewer };

test("work in a repository takes both agents from its paws.yaml", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("code");
  expect(await paws.profiles("code", parseRepositoryConfig(agentsYaml(named)))).toEqual({
    profiles: named,
    source: "repository",
  });
});

test("a paws.yaml that is missing or names no agents says what to add", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("code");
  const example = "agents: {implementer: {agent: claude}, reviewer: {agent: codex}}";
  const read = async (text: string) =>
    paws.profiles("code", { ...parseRepositoryConfig(text), mainCommit: "a" });
  const none = await read("version: 1\n");
  expect(none).toStartWith("`.agents/paws.yaml` names no agents.");
  expect(none).toContain(example);
  expect(await read("version: 1\nagents: { implementer: { agent: claude } }\n")).toStartWith(
    "`.agents/paws.yaml` names no reviewer.",
  );
  expect(await read("version: 1\nagents: { reviewer: { agent: claude } }\n")).toStartWith(
    "`.agents/paws.yaml` names no implementer.",
  );
  const missing = await paws.profiles("code", {
    vm: { packages: [] },
    missing: true,
    error: "`.agents/paws.yaml` is missing on main",
  });
  expect(missing).toStartWith(
    "`.agents/paws.yaml` is not committed on the branch that work starts from. Paws takes its agents",
  );
  expect(missing).toContain(example);
  const copied = /`(\{version: 1.*\})`/.exec(missing as string)![1]!;
  expect(repositoryAgents(paws.store, parseRepositoryConfig(copied))).toMatchObject({
    implementer: { agent: "claude" },
    reviewer: { agent: "codex" },
  });
});

test("an agent that isn't installed stops the work and is named, also in a preset", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("code");
  const read = (profiles: Partial<AgentProfiles>, presets?: Record<string, AgentProfiles>) =>
    paws.profiles("code", parseRepositoryConfig(agentsYaml(profiles, presets)));
  expect(await read({ reviewer: { agent: "opencode", model: null } })).toBe(
    "`.agents/paws.yaml` names OpenCode as the reviewer, and that agent isn't installed. Add it under Plugins, or name another agent in the file.",
  );
  expect(
    await read(named, { small: { implementer: { agent: "opencode", model: null }, reviewer } }),
  ).toContain("names OpenCode as the implementer of preset small, and that agent isn't installed");
  paws.broken.add("codex");
  expect(await read(named)).toContain(
    "names Codex as the reviewer, and that agent can't start with its current plugin settings",
  );
  paws.agents.push("opencode");
  expect(await read({ reviewer: { agent: "opencode", model: null } })).toMatchObject({
    source: "repository",
  });
});

const REFUSED_PROVIDERS: readonly (readonly [
  name: string,
  profile: AgentProfile,
  end: string,
  change?: { off?: string; types?: Record<string, string>; payer?: "workspace" },
])[] = [
  [
    "isn't installed",
    { agent: "opencode", provider: "west", model: "maker/one" },
    "the provider west for USE, and that provider isn't installed. Add it under Plugins, or name another provider in the file.",
  ],
  [
    "is off",
    { agent: "opencode", provider: "north", model: "maker/one" },
    "the provider North for USE, and that provider is off in this workspace. Turn it on under Plugins, or name another provider in the file.",
    { off: "north" },
  ],
  [
    "shares no format with the agent",
    { agent: "codex", provider: "anthropic", model: "maker/one" },
    "the provider Anthropic for USE, and Codex can't use it, because they share no format. Name another provider or agent in the file.",
  ],
  [
    "comes without a model",
    { agent: "opencode", provider: "north", model: null },
    "the provider North for USE, and the entry names no `model`. Add one of North's models.",
  ],
  [
    "comes with an effort",
    { agent: "codex", provider: "north", model: "maker/one", effort: "high" },
    "the provider North for USE, and `effort` doesn't work through North. Remove it from that entry.",
  ],
  [
    "doesn't list the model",
    { agent: "opencode", provider: "north", model: "maker/none" },
    "the provider North for USE, and North doesn't list the model maker/none. Name one of its models in the file.",
  ],
  [
    "has no model list yet",
    { agent: "opencode", provider: "south", model: "maker/one" },
    "the provider South for USE, and Paws has no list of South's models yet. Paws loads the list by itself, so try again in a few minutes.",
  ],
  [
    "serves the model without tools",
    { agent: "opencode", provider: "north", model: "maker/no-tools" },
    "the provider North for USE, and the model maker/no-tools can't call tools, which a coding agent needs. Name another model in the file.",
  ],
  [
    "serves the model in another format",
    { agent: "codex", provider: "north", model: "maker/chat-only" },
    "the provider North for USE, and Codex can't use the model maker/chat-only there, because they share no format. Name another model or agent in the file.",
  ],
  [
    "is named where only plan logins count",
    { agent: "codex", provider: "openai", model: null },
    "the provider OpenAI for USE, and this workspace allows only plan logins for Codex. Remove `provider` from that entry, or ask an admin to change the rule.",
    { types: { codex: "subscription" } },
  ],
  [
    "is missing where only API keys count",
    { agent: "codex", model: null },
    "no provider for USE, and this workspace allows only API keys for Codex. Add for example `provider: openai` to that entry.",
    { types: { codex: "api_key" } },
  ],
  [
    "is missing where the workspace pays",
    { agent: "opencode", model: null },
    "no provider for USE, and the workspace pays for this work with its API keys. Add for example `provider: north` to that entry.",
    { payer: "workspace" },
  ],
];

test.each(REFUSED_PROVIDERS)(
  "work stops and says what to change when a provider %s",
  async (_, profile, end, change) => {
    await using paws = await installed("claude", "codex", "opencode");
    const { store, workspaceId } = paws;
    await seed(
      store,
      inferenceModels(
        "north",
        { model: "maker/one" },
        { model: "maker/no-tools", tools: false },
        { model: "maker/chat-only", protocols: ["openai-chat"] },
      ),
    );
    await paws.queue("code");
    await store.transaction(function* (q) {
      if (change?.off)
        yield* records.updateSettingSteps(q, `workspace-plugins-off:${workspaceId}`, () =>
          JSON.stringify({ off: [`inference-provider:${change.off}`], revision: 1 }),
        );
      if (change?.types)
        yield* records.updateSettingSteps(q, `required-accounts:${workspaceId}`, () =>
          JSON.stringify(change.types),
        );
      if (change?.payer)
        yield* records.updateSettingSteps(q, `work-payer:${workspaceId}`, () => change.payer!);
    });
    const other: AgentProfile = change?.payer
      ? { agent: "claude", provider: "anthropic", model: "opus" }
      : { agent: "claude", model: "opus" };
    const good: AgentProfiles = {
      implementer: other,
      reviewer: { ...other, model: "sonnet" },
    };
    const read = (profiles: AgentProfiles, presets?: Record<string, AgentProfiles>) =>
      paws.profiles("code", parseRepositoryConfig(agentsYaml(profiles, presets)));
    const message = (use: string) => `\`.agents/paws.yaml\` names ${end.replace("USE", use)}`;
    expect(await read({ ...good, implementer: profile })).toBe(message("the implementer"));
    expect(await read({ ...good, reviewer: profile })).toBe(message("the reviewer"));
    expect(await read(good, { small: { ...good, implementer: profile } })).toBe(
      message("the implementer of preset small"),
    );
    expect(await read(good)).toEqual({ profiles: good, source: "repository" });
  },
);

test("Claude writes through a provider but doesn't review through one", async () => {
  await using paws = await installed("claude", "codex");
  await seed(paws.store, inferenceModels("north", { model: "maker/one" }));
  await paws.queue("code");
  const read = (profiles: AgentProfiles) =>
    paws.profiles("code", parseRepositoryConfig(agentsYaml(profiles)));
  const routed: AgentProfile = { agent: "claude", provider: "north", model: "maker/one" };
  expect(await read({ implementer: reviewer, reviewer: routed })).toBe(
    "`.agents/paws.yaml` names the provider North for the reviewer, and Claude can't review through North. Name another agent as the reviewer.",
  );
  const profiles = { implementer: routed, reviewer };
  expect(await read(profiles)).toEqual({ profiles, source: "repository" });
});

test("an agent that a person picked works as paws.yaml names it, or as the payer allows", async () => {
  await using paws = await installed("claude", "codex", "opencode");
  const { store, workspaceId } = paws;
  await seed(store, inferenceModels("north", { model: "maker/one" }));
  await paws.queue("code");
  const save = (key: string, value: string) =>
    store.run((q) => records.updateSettingSteps(q, `${key}:${workspaceId}`, () => value));
  const pick = async (agent: AgentProfile["agent"], file?: AgentProfiles) =>
    (
      await store.run((q) =>
        agentUseSteps(
          q,
          "code",
          workspaceId,
          agent,
          file && parseRepositoryConfig(agentsYaml(file)),
        ),
      )
    )?.profile;
  const routed: AgentProfile = { agent: "opencode", provider: "north", model: "maker/one" };
  expect(await pick("claude")).toEqual({ agent: "claude", model: null });
  expect(await pick("opencode", { implementer, reviewer: routed })).toEqual(routed);
  expect(await pick("codex", named)).toEqual({ agent: "codex", model: null });
  await save("required-accounts", JSON.stringify({ codex: "api_key" }));
  expect(await pick("codex")).toEqual({ agent: "codex", provider: "openai", model: null });
  await save("work-payer", "workspace");
  expect(await pick("claude")).toEqual({ agent: "claude", provider: "anthropic", model: null });
  expect(await paws.profiles("code", undefined, true)).toMatchObject({
    profiles: { implementer: { agent: "claude", provider: "anthropic" } },
  });
});

test("work without a known repository gets a stand-in for placement only", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("code");
  expect(await paws.profiles("code")).toBe(
    "Paws reads the agents from `.agents/paws.yaml` once this work has a repository.",
  );
  expect(await paws.profiles("code", undefined, true)).toMatchObject({
    profiles: { implementer: { agent: "claude" }, reviewer: { agent: "claude" } },
  });
  paws.agents.splice(0);
  expect(await paws.profiles("code", undefined, true)).toBe("Add a coding agent under Plugins.");
});

test("a run's saved agent stays, and work stops when that agent is gone", async () => {
  await using paws = await installed("claude", "codex");
  const { store, agents } = paws;
  const read = (id: string) => store.transaction((q) => itemAgentSteps(q, id));
  const save = (itemId: string, agent: string, source: string, model: string | null = null) =>
    store.transaction(function* (q) {
      const row = yield* records.insertRunSteps(q, { itemId, agent, now: NOW });
      yield* records.setCurrentRunSteps(q, itemId, row.id);
      const profiles = { implementer: { agent, model } };
      const sources = { implementer: source };
      yield* records.insertRunProfileIfMissingSteps(q, row.id, { profiles, sources }, NOW);
    });
  await paws.queue("fresh");
  expect(await read("fresh")).toEqual({ reason: null });
  await paws.queue("saved");
  await save("saved", "claude", "repository");
  expect(await read("saved")).toEqual({ reason: null });
  await paws.queue("chosen");
  await save("chosen", "codex", "override", "kept");
  expect(await read("chosen")).toEqual({
    override: { agent: "codex", model: "kept" },
    reason: null,
  });
  await paws.queue("retired");
  await save("retired", "grok", "workspace");
  expect(await read("retired")).toMatchObject({
    reason: "Agent not installed: grok",
    gone: { agent: "grok", installed: ["claude", "codex"] },
  });
  await store.transaction((q) =>
    records.enqueueJobSteps(q, {
      queue: JOB_KIND.resume,
      payload: { itemId: "retired", handoff: "Continue", recoveryAgent: "claude" },
      now: NOW + 1,
    }),
  );
  expect(await read("retired")).toMatchObject({ override: { agent: "claude", model: null } });
  agents.shift();
  expect(await read("saved")).toMatchObject({ reason: "Agent not installed: claude" });
  expect(await read("retired")).toMatchObject({ reason: "Agent not installed: claude" });
  paws.broken.add("codex");
  expect(await read("chosen")).toMatchObject({
    reason: "The installed plugin cannot launch codex with its current configuration",
  });
});

test("the queue shows why an item has no agent", async () => {
  await using paws = await installed("codex");
  await paws.queue("pending");
  const blocked = (): never => {
    throw new Error("No runner may be asked");
  };
  const file = parseRepositoryConfig(agentsYaml(named));
  const outcome = await paws.store.transaction((q) =>
    itemRunnersSteps(
      {
        repositoryAdmissions: new Map(),
        now: () => NOW,
        admissionProfilesSteps: function* (tx, item, onBlocked) {
          const found = yield* itemProfilesSteps(tx, item.id, file);
          if (typeof found !== "string") return found.profiles;
          onBlocked?.(found);
          return undefined;
        },
      },
      q,
      "pending",
      blocked,
      loadSettings(paws.home),
      new Map(),
    ),
  );
  expect(queueWaitingFor(outcome, false, "").text).toContain(
    "names Claude as the implementer, and that agent isn't installed",
  );
});

test("work without agents gets no new VM", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("waiting");
  type Asked = { probeAgent?: string };
  const requested: Array<string | undefined> = [];
  const place = () =>
    paws.store.transaction((q) =>
      placeAndReportIssueVmSteps(
        {
          repositoryAdmissions: new Map(),
          now: () => NOW,
          options: {
            issueVm: (_q: unknown, _itemId: string, _now: number, options?: Asked) =>
              records.syncSteps(() => {
                requested.push(options?.probeAgent);
                return null;
              }),
          },
          admissionProfilesSteps: function* (
            tx: Parameters<typeof itemProfilesSteps>[0],
            item: { id: string },
          ) {
            const found = yield* itemProfilesSteps(tx, item.id, undefined, {
              placing: true,
            });
            return typeof found === "string" ? undefined : found.profiles;
          },
        } as unknown as IssueVmPlacementState,
        q,
        "waiting",
      ),
    );
  await place();
  expect(requested).toEqual(["claude"]);
  paws.agents.splice(0);
  await place();
  expect(requested).toEqual(["claude"]);
});
