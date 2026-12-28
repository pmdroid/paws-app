import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createAgentAccount,
  saveTaskMode,
  insertRunSteps,
  setCurrentRunSteps,
  postgresDb,
  setWorkspacePluginSwitchSteps,
  workspacePluginSwitchesSteps,
} from "../src/db";
import { itemAgentSteps, itemPluginProfilesWaitSteps } from "../src/loop/workspace-agent";
import { itemRunnersSteps } from "../src/loop/issue-vm-placement";
import { queueWaitingFor } from "../src/loop/queue-waiting-for";
import { loadSettings } from "../src/config";
import { tempHome } from "./helpers";
import { useFixtureAgents } from "./fixture-agents";
import { repositoryProfileSteps } from "../src/runner-models";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

test("the workspace can turn an agent off without losing existing work or accounts", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId, queue } = await workspaceWithRunners(db);
    const who = { workspaceId: workspace.id, userId };
    const registry = () => [{ id: "opencode", label: "OpenCode", version: "1.0.0" }];
    const store = postgresDb(db.orm, undefined, undefined, undefined, registry);
    const input = { ...who, ownerUserId: userId, agent: "opencode", label: "Old", now: NOW };
    const existing = await createAgentAccount(store, input);
    const id = "agent-provider:opencode";
    const toggle = (enabled: boolean, expectedRevision: number) =>
      store.transaction((q) =>
        setWorkspacePluginSwitchSteps(q, who, { id, enabled, expectedRevision }, NOW),
      );
    expect(await toggle(false, 0)).toMatchObject({ status: 200 });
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
    await queue("waiting");
    const profiles = {
      implementer: { agent: "opencode" as const, model: null },
      reviewer: { agent: "opencode" as const, model: "other" },
    };
    const wait = async (itemId: string) => {
      await store.transaction((q) => itemAgentSteps(q, itemId));
      return store.run((q) => itemPluginProfilesWaitSteps(q, itemId, profiles));
    };
    expect(await wait("waiting")).toBeNull();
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
    expect(await toggle(false, 2)).toMatchObject({ status: 200 });
    expect(await wait("waiting")).toBeNull();
    await queue("new");
    expect(await wait("new")).toBe(
      "opencode is off for this workspace. Turn this plugin on, or name another implementer in paws.yaml.",
    );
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
    expect(selection).toEqual({ reason: null });
    expect(switched).toMatchObject({ status: 200 });
    const profile = { agent: "opencode" as const, model: null };
    const waits = () =>
      store.run((q) =>
        itemPluginProfilesWaitSteps(q, "racing", { implementer: profile, reviewer: profile }),
      );
    // Why: Either may come first. Work that looked first keeps the agent, and later work waits.
    expect([
      null,
      "opencode is off for this workspace. Turn this plugin on, or name another implementer in paws.yaml.",
    ]).toContain(await waits());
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
      "name another reviewer in paws.yaml",
    );
    expect(
      await store.run((q) =>
        repositoryProfileSteps(q, undefined, "newer", "implementer", profile.reviewer),
      ),
    ).toBe("this agent is off for this workspace");
    const home = tempHome();
    useFixtureAgents(home);
    const refusedRunner = () => {
      throw new Error("Runner placement must not run");
    };
    const outcome = await store.transaction((q) =>
      itemRunnersSteps(
        {
          now: () => NOW,
          repositoryAdmissions: new Map(),
          admissionProfilesSteps: function* (tx, item, onBlocked) {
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
    expect(queueWaitingFor(outcome, false, "").text).toContain(
      "name another reviewer in paws.yaml",
    );
    await saveTaskMode(store, "newer", "answer");
    expect(await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile))).toBeNull();
    expect(
      await store.run((q) => itemPluginProfilesWaitSteps(q, "newer", profile, true)),
    ).toContain("name another reviewer in paws.yaml");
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
      "name another reviewer in paws.yaml",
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
