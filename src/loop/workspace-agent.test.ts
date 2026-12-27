import { agentsYaml, useFixtureAgents } from "../../test/fixture-agents";
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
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
import { itemAgentSteps, itemProfilesSteps, unsupportedProviderCommand } from "./workspace-agent";
import { tempStore } from "../../test/pglite";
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
  const store = records.postgresDb(db.orm, undefined, undefined, undefined, registry);
  const home = tempHome();
  const settings = useFixtureAgents(home);
  return {
    store,
    home,
    agents,
    broken,
    async queue(id: string, mode?: "answer" | "plan" | "artifact") {
      await queue(id);
      if (mode) await records.saveTaskMode(store, id, mode);
    },
    profiles: (id: string, file?: RepositoryConfig, placing = false) =>
      store.transaction((q) =>
        itemProfilesSteps(q, id, file, { home, readsRepositories: true, placing }),
      ),
    async [Symbol.asyncDispose]() {
      settings.release();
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

test("work without a repository takes the installation's agents, read on each use", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("question", "answer");
  expect(await paws.profiles("question")).toMatchObject({
    profiles: { implementer: { agent: "claude", model: null } },
    source: "workspace",
  });
  const path = join(paws.home, "paws.yaml");
  await Bun.write(path, agentsYaml({ implementer: { agent: "codex", model: "gpt" } }));
  expect(await paws.profiles("question")).toMatchObject({
    profiles: { implementer: { agent: "codex", model: "gpt" } },
  });
  await Bun.write(path, agentsYaml({ implementer: { agent: "opencode", model: null } }));
  expect(await paws.profiles("question")).toBe(
    `The installation's \`paws.yaml\` names OpenCode as the implementer, and that agent isn't installed. Add it under Plugins, or name another agent in the file.`,
  );
  // Why: A question has no review, so an absent reviewer doesn't stop it.
  await Bun.write(path, agentsYaml({ reviewer: { agent: "opencode", model: null } }));
  expect(await paws.profiles("question")).toMatchObject({ source: "workspace" });
  rmSync(path);
  const missing = await paws.profiles("question");
  expect(missing).toStartWith("Work without a repository takes its agents from the installation's");
  expect(missing).toContain("agents: {implementer: {agent: claude}");
  expect(missing).not.toContain(paws.home);
});

test("code work without a known repository gets a stand-in for placement only", async () => {
  await using paws = await installed("claude", "codex");
  await paws.queue("code");
  expect(await paws.profiles("code")).toBe(
    "Paws reads the agents from `.agents/paws.yaml` once this work has a repository.",
  );
  expect(await paws.profiles("code", undefined, true)).toMatchObject({
    profiles: { implementer: { agent: "claude" }, reviewer: { agent: "codex" } },
  });
  rmSync(join(paws.home, "paws.yaml"));
  expect(await paws.profiles("code", undefined, true)).toMatchObject({
    profiles: { implementer: { agent: "claude", model: null } },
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
    retired: true,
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
          const found = yield* itemProfilesSteps(tx, item.id, file, {
            home: paws.home,
            readsRepositories: true,
          });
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
  await paws.queue("question", "answer");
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
              home: paws.home,
              readsRepositories: true,
              placing: true,
            });
            return typeof found === "string" ? undefined : found.profiles;
          },
        } as unknown as IssueVmPlacementState,
        q,
        "question",
      ),
    );
  await place();
  expect(requested).toEqual(["claude"]);
  rmSync(join(paws.home, "paws.yaml"));
  await place();
  expect(requested).toEqual(["claude"]);
});

test("a plugin agent runs code tasks only", () => {
  expect(unsupportedProviderCommand("sample", "answer")).toContain(
    "cannot use sample for answer tasks",
  );
  expect(unsupportedProviderCommand("sample", "probe")).toContain("independent review");
  expect(unsupportedProviderCommand("codex", "probe")).toBeNull();
});
