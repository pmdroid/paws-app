import { expect, test } from "bun:test";
import {
  REPOSITORY_AGENT_SETTINGS_PATH,
  handleRepositoryAgentSettingsRequest,
} from "../src/settings";
import { tempStore } from "./pglite";
import { REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

test("repository agent settings require admin access and expose trusted requests", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace } = await workspaceWithRunners(db);
    const reviewer = { agent: "claude", model: "opus" } as const;
    const mainCommit = "a".repeat(40);
    const implementer = { agent: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
    const url = `http://localhost${REPOSITORY_AGENT_SETTINGS_PATH}?repository=${REPOSITORY.toUpperCase()}`;
    const call = (role: string, method: string, body?: unknown, csrfToken = "csrf") =>
      handleRepositoryAgentSettingsRequest(
        new Request(url, {
          method,
          body: JSON.stringify(body),
          headers: { "x-paws-csrf": csrfToken, "content-type": "application/json" },
        }),
        {
          store: db,
          workspaceId: workspace.id,
          role,
          csrfToken: "csrf",
          audit: async () => {},
          readConfig: async () => ({
            vm: { packages: [] },
            mainCommit,
            agents: { implementer, reviewer },
          }),
        },
      );
    expect((await call("member", "GET")).status).toBe(403);
    expect((await call("member", "PUT", {})).status).toBe(403);
    expect((await call("admin", "PUT", {}, "bad")).status).toBe(403);
    expect(
      (await call("admin", "PUT", { reviewer: { agent: "unknown", model: null } })).status,
    ).toBe(400);
    const settings = {
      allowedAgents: ["claude"],
      allowedModels: { codex: ["gpt-6.1-sol"] },
      maxEffort: { codex: "medium" },
      reviewer,
    };
    expect((await call("admin", "PUT", settings)).status).toBe(200);
    expect(await (await call("admin", "GET")).json()).toEqual({
      repository: REPOSITORY,
      ...settings,
      mainCommit,
      requested: { implementer, reviewer },
    });
  } finally {
    await close();
  }
});
