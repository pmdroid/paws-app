import { expect, test } from "bun:test";
import {
  createAgentAccount,
  postgresDb,
  setWorkspacePluginSwitchSteps,
  workspaceAgentChoiceSteps,
  workspacePluginSwitchesSteps,
  chooseWorkspaceAgentSteps,
} from "../src/db";
import { itemAgentSteps } from "../src/loop/workspace-agent";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

test("the workspace can turn an agent off without losing existing work or accounts", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId, queue } = await workspaceWithRunners(db);
    const who = { workspaceId: workspace.id, userId };
    const agents = [{ id: "opencode", label: "OpenCode", version: "1.0.0" }];
    const registry = () => agents;
    const store = postgresDb(db.orm, undefined, undefined, undefined, registry);
    const input = { ...who, ownerUserId: userId, agent: "opencode", label: "Old", now: NOW };
    const existing = await createAgentAccount(store, input);
    const id = "agent-provider:opencode";
    const toggle = (enabled: boolean, expectedRevision: number) =>
      store.transaction((q) =>
        setWorkspacePluginSwitchSteps(q, who, { id, enabled, expectedRevision }, NOW),
      );
    const choice = () => store.run((q) => workspaceAgentChoiceSteps(q, workspace.id));
    expect((await choice()).selected?.agent).toBe("opencode");
    expect(await toggle(false, 0)).toMatchObject({ status: 200 });
    expect(await choice()).toMatchObject({
      agents: [],
      selected: null,
      reason: "Add a coding agent",
    });
    await expect(createAgentAccount(store, { ...input, label: "New" })).rejects.toThrow(
      "off for this workspace",
    );
    const accounts = await store.run((q) => q.all(q.orm.select().from(q.t.agentAccount)));
    expect(accounts.find((row) => row.id === existing.id)).toBeDefined();
    expect(await store.run((q) => workspacePluginSwitchesSteps(q, "another"))).toEqual({
      revision: 0,
      off: [],
    });
    expect(await toggle(true, 1)).toMatchObject({ status: 200 });
    const current = await choice();
    expect(
      await store.transaction((q) =>
        chooseWorkspaceAgentSteps(q, who, { agent: "opencode", revision: current.revision }, NOW),
      ),
    ).toBe(200);
    await queue("waiting");
    expect(await store.transaction((q) => itemAgentSteps(q, "waiting"))).toMatchObject({
      profile: { agent: "opencode" },
    });
    expect(await toggle(false, 2)).toMatchObject({
      status: 409,
      error: expect.stringContaining("Workspace › Agents"),
    });
    expect(
      await store.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          { ...who, userId: "missing-member" },
          { id, enabled: false, expectedRevision: 2 },
          NOW,
        ),
      ),
    ).toMatchObject({ status: 403 });
    agents.push({ id: "codex", label: "Codex", version: "1.0.0" });
    const changed = await choice();
    expect(
      await store.transaction((q) =>
        chooseWorkspaceAgentSteps(q, who, { agent: "codex", revision: changed.revision }, NOW),
      ),
    ).toBe(200);
    expect(await toggle(false, 2)).toMatchObject({ status: 200 });
    expect(await store.transaction((q) => itemAgentSteps(q, "waiting"))).toMatchObject({
      profile: { agent: "opencode" },
    });
    await queue("new");
    expect(await store.transaction((q) => itemAgentSteps(q, "new"))).toMatchObject({
      profile: { agent: "codex" },
    });
  } finally {
    await close();
  }
});

test("first work selection and switching the last agent off share a fence", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId, queue } = await workspaceWithRunners(db);
    const registry = () => [{ id: "opencode", label: "OpenCode", version: "1.0.0" }];
    const store = postgresDb(db.orm, undefined, undefined, undefined, registry);
    await queue("racing");
    const who = { workspaceId: workspace.id, userId };
    const [selection, switched] = await Promise.all([
      store.run((q) => itemAgentSteps(q, "racing")),
      store.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          who,
          { id: "agent-provider:opencode", enabled: false, expectedRevision: 0 },
          NOW,
        ),
      ),
    ]);
    expect(Number(selection?.profile !== null) + Number(switched.status === 200)).toBe(1);
    if (switched.status === 200) expect(selection).toMatchObject({ reason: "Add a coding agent" });
    else expect(selection).toMatchObject({ profile: { agent: "opencode" } });
  } finally {
    await close();
  }
});
