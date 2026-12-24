import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  putWorkspaceUser,
  recordRunnerCapacity,
  recordLinearInstallation,
  syncWorkspaceMember,
} from "../src/db";
import { createRunnerHelpers } from "../src/runner-helpers";
import { workspaceId } from "../src/workspace";
import { CURRENT_RUNNER_RELEASE, seed, signInFixtureRunner } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const stores: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function fixture(catalog: boolean) {
  const store = await tempStore();
  stores.push(store);
  const { db } = store;
  const at = 1_800_000_000_000;
  const workspace = workspaceId();
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({
      id: workspace,
      linearOrganizationId: "alias-org",
      name: "Alias",
      createdAt: at,
    }),
  );
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "alias-owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  await syncWorkspaceMember(db, {
    workspaceId: workspace,
    userId,
    role: "admin",
    active: true,
    teamIds: [],
    now: at,
  });
  const runnerId = workspaceId();
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.runner).values({
        id: runnerId,
        workspaceId: workspace,
        ownerUserId: userId,
        name: "Alias runner",
        status: "active",
        createdAt: at,
        lastSeenAt: at,
      }),
    (q) =>
      q.orm
        .insert(q.t.runnerHostStatus)
        .values({ runnerId, runnerVersion: CURRENT_RUNNER_RELEASE, reportedAt: at }),
  );
  await signInFixtureRunner(db, runnerId, "claude");
  if (catalog)
    await seed(db, (q) =>
      q.orm.insert(q.t.agentModelCatalog).values({
        runnerId,
        userId,
        agent: "claude",
        model: "",
        resultJson: {
          executionId: "01M5GCQ27RE0YMKT767K0P3451",
          commandId: "probe-1",
          role: "implementer",
          stopReason: "end_turn",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          models: [
            { id: "default", name: "Default (recommended)" },
            { id: "sonnet", name: "Sonnet 5.5" },
            { id: "opus", name: "Opus 5.5" },
          ],
        },
        updatedAt: at,
      }),
    );
  await recordRunnerCapacity(db, runnerId, 1, 1, 4);
  const helpers = createRunnerHelpers({
    store: db,
    keyId: "alias",
    privateKey: generateKeyPairSync("ed25519").privateKey,
    now: () => at,
  });
  return async (model: string | null) => {
    const sessionId = crypto.randomUUID();
    await recordLinearInstallation(db, {
      organizationId: "alias-org",
      oauthClientId: "app",
      appUserId: "app-user",
      sessionId,
      teamId: "team",
      observedAtMs: at,
    });
    const { command } = await helpers.dispatch({
      runnerId,
      sessionId,
      purpose: "conversation",
      conversation: { itemId: "item", runId: "run", resumeSessionId: sessionId },
      profile: { agent: "claude", model },
      prompt: "Explain this request.",
    });
    return command.profile.model;
  };
}

test("a helper turn sends the runner's alias for a full Claude model id", async () => {
  expect(await (await fixture(true))("claude-opus-5-5")).toBe("opus");
  expect(await (await fixture(true))("claude-sonnet-5-5")).toBe("sonnet");
});

test("a helper turn keeps an alias, no model, or an id without a catalog as given", async () => {
  expect(await (await fixture(true))("opus")).toBe("opus");
  expect(await (await fixture(true))(null)).toBeNull();
  expect(await (await fixture(false))("claude-opus-5-5")).toBe("claude-opus-5-5");
});
