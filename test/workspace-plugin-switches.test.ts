import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAgentAccount,
  saveTaskMode,
  insertRunSteps,
  setCurrentRunSteps,
  postgresDb,
  setWorkspacePluginSwitchSteps,
  workspaceAgentChoiceSteps,
  workspacePluginSwitchesSteps,
  chooseWorkspaceAgentSteps,
} from "../src/db";
import { itemAgentSteps, itemPluginProfilesWaitSteps } from "../src/loop/workspace-agent";
import { itemRunnersSteps } from "../src/loop/issue-vm-placement";
import { queueWaitingFor } from "../src/loop/queue-waiting-for";
import { loadSettings, useMemorySettings } from "../src/config";
import { tempHome } from "./helpers";
import { repositoryProfileSteps } from "../src/runner-models";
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

test("new work holds for disabled reviewers and repo profiles while a previous pin continues", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId, queue } = await workspaceWithRunners(db);
    const who = { workspaceId: workspace.id, userId };
    const registry = () => [
      { id: "opencode", label: "OpenCode", version: "1.0.0" },
      { id: "codex", label: "Codex", version: "1.0.0" },
    ];
    const store = postgresDb(db.orm, undefined, undefined, undefined, registry);
    const profile = {
      implementer: { agent: "opencode" as const, model: null },
      reviewer: { agent: "codex" as const, model: null },
    };
    const current = await store.run((q) => workspaceAgentChoiceSteps(q, workspace.id));
    expect(
      await store.transaction((q) =>
        chooseWorkspaceAgentSteps(q, who, { agent: "opencode", revision: current.revision }, NOW),
      ),
    ).toBe(200);
    await queue("older");
    await store.transaction((q) => itemAgentSteps(q, "older"));
    const switchCodex = (enabled: boolean, expectedRevision: number) =>
      store.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          who,
          { id: "agent-provider:codex", enabled, expectedRevision },
          NOW,
        ),
      );
    expect(await switchCodex(false, 0)).toMatchObject({ status: 200 });
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "older", profile))).toBeNull();
    await queue("newer");
    await store.transaction((q) => itemAgentSteps(q, "newer"));
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toContain(
      "Choose an enabled reviewer",
    );
    expect(
      await store.run((q) =>
        itemPluginProfilesWaitSteps(q, "newer", {
          ...profile,
          reviewer: { agent: "claude", model: null },
          reviewerFallback: profile.reviewer,
        }),
      ),
    ).toContain("Choose an enabled reviewer fallback");
    expect(
      await store.run((q) =>
        repositoryProfileSteps(q, undefined, "newer", "implementer", profile.reviewer),
      ),
    ).toBe("this agent is off for this workspace");
    const home = tempHome();
    useMemorySettings(home);
    const refusedRunner = () => {
      throw new Error("Runner placement must not run");
    };
    const outcome = await store.transaction((q) =>
      itemRunnersSteps(
        {
          now: () => NOW,
          repositoryAdmissions: new Map(),
          admissionProfilesSteps: function* (tx, item, _, onBlocked) {
            const detail = yield* itemPluginProfilesWaitSteps(tx, item.id, profile);
            if (detail) {
              onBlocked?.(detail);
              return undefined;
            }
            return profile;
          },
        },
        q,
        "newer",
        refusedRunner,
        loadSettings(home),
        new Map(),
      ),
    );
    expect(queueWaitingFor(outcome, false, "").text).toContain("Choose an enabled reviewer");
    await saveTaskMode(store, "newer", "answer");
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toBeNull();
    expect(
      await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile, true)),
    ).toContain("Choose an enabled reviewer");
    for (const mode of ["plan", "artifact"] as const) {
      await queue(mode);
      await saveTaskMode(store, mode, mode);
      await store.transaction((q) => itemAgentSteps(q, mode));
      expect(await store.run((q) => itemPluginProfilesWaitSteps(q, mode, profile))).toBeNull();
    }
    await store.transaction(function* (q) {
      const run = yield* insertRunSteps(q, { itemId: "newer", agent: "opencode", now: NOW });
      yield* setCurrentRunSteps(q, "newer", run.id);
    });
    await store.transaction((q) =>
      q.exec(
        q.orm
          .update(q.t.workItemTask)
          .set({ mode: "code" })
          .where(eq(q.t.workItemTask.itemId, "newer")),
      ),
    );
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toContain(
      "Choose an enabled reviewer",
    );

    expect(await switchCodex(true, 1)).toMatchObject({ status: 200 });
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toBeNull();
    expect(
      await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile, false, true)),
    ).toBeNull();
    expect(await switchCodex(false, 2)).toMatchObject({ status: 200 });
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toBeNull();
  } finally {
    await close();
  }
});
