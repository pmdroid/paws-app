import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeRepositoryConfigReader } from "../src/repository-config";
import {
  REPOSITORY_AGENT_SETTINGS_PATH,
  handleRepositoryAgentSettingsRequest,
} from "../src/settings";
import { tempStore } from "./pglite";
import { REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

test("repository agent settings scope member reads and require admin access to write", async () => {
  const { db, close } = await tempStore();
  const home = join(tmpdir(), randomUUID());
  try {
    const { workspace } = await workspaceWithRunners(db);
    const reviewer = { agent: "claude", model: "opus" } as const;
    const mainCommit = "a".repeat(40);
    const implementer = { agent: "codex", model: "gpt-6.2-sol", effort: "high" } as const;
    const config = createFakeRepositoryConfigReader();
    const url = `http://localhost${REPOSITORY_AGENT_SETTINGS_PATH}?repository=${REPOSITORY.toUpperCase()}`;
    const call = (
      role: string,
      method: string,
      body?: unknown,
      csrfToken = "csrf",
      teamIds = ["team"],
    ) =>
      handleRepositoryAgentSettingsRequest(
        new Request(url, {
          method,
          body: JSON.stringify(body),
          headers: { "x-paws-csrf": csrfToken, "content-type": "application/json" },
        }),
        {
          store: db,
          home,
          teamIds,
          workspaceId: workspace.id,
          role,
          csrfToken: "csrf",
          audit: async () => {},
          readConfig: async (repository) => ({ ...(await config.read(repository)), mainCommit }),
        },
      );
    expect((await call("member", "GET", undefined, "csrf", ["other"])).status).toBe(404);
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
    config.files.set(
      REPOSITORY,
      "version: 1\nagents:\n  allowed: [codex]\n  implementer: { agent: codex, model: gpt-6.2-sol, effort: high }\n  reviewer: { agent: codex }\n",
    );
    const requested = { implementer, reviewer: { agent: "codex", model: null } };
    const member = await call("member", "GET");
    const { effective, ...fields } = (await member.json()) as Record<string, unknown>;
    expect(fields).toEqual({ repository: REPOSITORY, mainCommit, requested });
    expect(effective).toEqual(expect.any(Object));
    expect(await (await call("admin", "GET")).json()).toEqual({
      repository: REPOSITORY,
      ...settings,
      allowedAgents: ["codex"],
      reviewer: { agent: "codex", model: null },
      source: {
        allowedAgents: "paws.yaml",
        allowedModels: "dashboard",
        maxEffort: "dashboard",
        reviewer: "paws.yaml",
      },
      mainCommit,
      requested,
      effective,
    });
    expect((await call("admin", "PUT", { allowedAgents: null })).status).toBe(409);
    expect((await call("admin", "PUT", { reviewer })).status).toBe(409);
    expect((await call("admin", "PUT", { maxEffort: { codex: "high" } })).status).toBe(200);
    config.files.clear();
    expect(await (await call("admin", "GET")).json()).toMatchObject({
      allowedAgents: settings.allowedAgents,
      reviewer,
      effective: { reviewer: { profile: reviewer, reason: "Set by an admin" } },
      maxEffort: { codex: "high" },
      source: { allowedAgents: "dashboard", allowedModels: "default", reviewer: "dashboard" },
    });
  } finally {
    await close();
  }
});
