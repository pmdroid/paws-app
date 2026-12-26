import { useMemorySettings } from "../src/config";
import { handleAgentSettingsRequest, type AgentSettingsOptions } from "../src/settings";
import { tempHome } from "./helpers";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  postgresDb,
  workspaceAgentChoiceSteps,
  chooseWorkspaceAgentSteps,
  preserveAgentChoicesSteps,
} from "../src/db";
import { tempStore } from "./pglite";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

const claude = { id: "claude", label: "Claude", version: "1.0.0" };
const codex = { id: "codex", label: "Codex", version: "1.0.0" };

test("only workspaces at upgrade inherit the previous agent and model, once", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace } = await workspaceWithRunners(db);
    const profile = { agent: "codex", model: "old-model", effort: "high" };
    const upgrade = (agent: string) =>
      db.transaction((q) => preserveAgentChoicesSteps(q, { ...profile, agent }, NOW));
    await upgrade("codex");
    await db.run((q) =>
      q.exec(q.orm.insert(q.t.workspace).values({ id: "new", name: "New", createdAt: NOW + 1 })),
    );
    await upgrade("claude");
    const store = postgresDb(db.orm, undefined, undefined, undefined, () => [claude, codex]);
    expect(await store.run((q) => workspaceAgentChoiceSteps(q, workspace.id))).toMatchObject({
      selected: profile,
      reason: null,
    });
    expect(await store.run((q) => workspaceAgentChoiceSteps(q, "new"))).toMatchObject({
      selected: null,
      version: 0,
    });
  } finally {
    await close();
  }
});

test("choice follows the workspace registry and refuses stale or unauthorized settings", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId } = await workspaceWithRunners(db);
    const workspaceId = workspace.id;
    let agents: (typeof claude)[] = [];
    const store = postgresDb(db.orm, undefined, undefined, undefined, (id) =>
      id === workspaceId ? agents : [],
    );
    const read = () => store.run((q) => workspaceAgentChoiceSteps(q, workspaceId));
    const choose = (agent: string, revision: string) =>
      store.transaction((q) =>
        chooseWorkspaceAgentSteps(q, { workspaceId, userId }, { agent, revision }, NOW),
      );
    expect(await read()).toMatchObject({ selected: null, reason: "Add a coding agent" });
    agents = [codex];
    expect(await read()).toMatchObject({ selected: { agent: "codex" }, reason: null });
    agents = [claude, codex];
    const initial = await read();
    expect(initial.selected).toBeNull();
    expect(initial.reason).toContain("admin");
    expect(await choose("unknown", initial.revision)).toBe(400);
    agents = [{ ...claude, version: "2.0.0" }, codex];
    expect(await choose("claude", initial.revision)).toBe(409);
    const { revision } = await read();
    expect(
      (await Promise.all([choose("claude", revision), choose("codex", revision)])).sort(),
    ).toEqual([200, 409]);
    const winner = (await read()).selected!;
    agents = agents.filter((a) => a.id !== winner.agent);
    expect(await read()).toMatchObject({
      selected: winner,
      reason: `Agent not installed: ${winner.agent}`,
    });
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workspaceMember)
          .set({ role: "member" })
          .where(eq(q.t.workspaceMember.userId, userId)),
      ),
    );
    expect(await choose(agents[0]!.id, (await read()).revision)).toBe(403);
    expect((await read()).selected).toEqual(winner);
  } finally {
    await close();
  }
});

test("admin settings save only an installed agent for the authenticated workspace", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId } = await workspaceWithRunners(db);
    const home = tempHome();
    useMemorySettings(home);
    const store = postgresDb(db.orm, undefined, undefined, undefined, (id) =>
      id === workspace.id ? [claude, codex] : [],
    );
    const settings: AgentSettingsOptions = {
      home,
      csrfToken: "test-token",
      repos: [],
      role: "admin",
      workspaceChoice: { workspaceId: workspace.id, userId, store },
    };
    const call = async (options: AgentSettingsOptions, body?: unknown, csrf = settings.csrfToken) =>
      (await handleAgentSettingsRequest(
        new Request("http://127.0.0.1:8787/api/settings/agents", {
          method: body ? "PUT" : "GET",
          headers: { "Content-Type": "application/json", "x-paws-csrf": csrf },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        options,
      ))!;
    const view = async () => {
      const data = (await (await call(settings)).json()) as {
        workspaceChoice: { revision: string; selected: unknown; agents: unknown[] };
      };
      return data.workspaceChoice;
    };
    const { merge: _merge, ...legacy } = (await (await call(settings)).json()) as Record<
      string,
      unknown
    >;
    const snapshot = await view();
    expect(snapshot).toMatchObject({ agents: [claude, codex], selected: null });
    const body = { workspaceChoice: { agent: "codex", revision: snapshot.revision } };
    expect((await call({ ...settings, role: "member" }, body)).status).toBe(403);
    expect((await call(settings, body, "other")).status).toBe(403);
    expect((await call(settings, { ...body, workspaceId: "other" })).status).toBe(400);
    expect((await call(settings, body)).status).toBe(200);
    expect((await call(settings, body)).status).toBe(409);
    const queue = { startTimeoutHours: 12, maxRunningPerOwner: 3 };
    expect((await call(settings, { ...body, queue })).status).toBe(400);
    const saved = await call(settings, { ...legacy, queue });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      queue,
      workspaceChoice: { selected: { agent: "codex" } },
    });
    expect((await view()).selected).toEqual({ agent: "codex", model: null });
  } finally {
    await close();
  }
});
