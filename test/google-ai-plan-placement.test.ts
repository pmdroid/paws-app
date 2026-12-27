import { afterEach, expect, test } from "bun:test";
import { createSignInPolicy } from "../src/agent-auth";
import {
  postgresDb,
  agentAccountOverviewSteps,
  insertRunSteps,
  listAgentBindings,
  recordAccountObservation,
  recordRunnerAccountCapability,
  saveRunProfileSteps,
  setAgentAccountSignInMethodSteps,
  setCurrentRunSteps,
  signOutAgentAccountSteps,
} from "../src/db";
import { createRunnerPlacement } from "../src/runner-placement";
import { createRunnerModelCatalog } from "../src/runner-models";
import { GOOGLE_AI_PLAN_MODELS, RUNNER_OPENCODE_MEMORY_PROTOCOL } from "../src/runner-protocol";
import { ownAgent } from "./plugin-sources";
import { tempStore } from "./pglite";
import { seed, signInFixtureRunner } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const MODEL = "google-ai-plan/gemini-4-neon";

async function fixture(stored = true) {
  const store = await tempStore();
  close = store.close;
  const db = postgresDb(store.db.orm, undefined, undefined, createSignInPolicy(ownAgent));
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const runnerId = await pair("plan", 2, null);
  await signInFixtureRunner(db, runnerId, "opencode");
  const binding = (await listAgentBindings(db, workspace.id)).find(
    (row) => row.agent === "opencode",
  )!;
  await db.transaction((q) =>
    setAgentAccountSignInMethodSteps(q, binding.accountId, "google-ai-plan"),
  );
  await queue("item");
  const profile = (agents?: object) =>
    db.transaction(function* (q) {
      const run = yield* insertRunSteps(q, {
        itemId: "item",
        now: NOW,
        status: "active",
        kind: "implement",
        agent: "opencode",
      });
      yield* setCurrentRunSteps(q, "item", run.id);
      yield* saveRunProfileSteps(
        q,
        run.id,
        { repositoryConfig: { vm: { packages: [] }, ...(agents ? { agents } : {}) } },
        NOW,
      );
    });
  if (stored) await profile();
  const candidates = async (at: number, model = MODEL) => {
    await seed(db, (q) => q.orm.update(q.t.runner).set({ lastSeenAt: at }));
    const rejected: string[] = [];
    const found = await createRunnerPlacement({ store: db, now: () => at }).candidates({
      itemId: "item",
      profile: { agent: "opencode", model },
      role: "implementer",
      purpose: "work",
      onRejected: ({ code, detail }) => void rejected.push(`${code}: ${detail}`),
    });
    return { ids: found.map((runner) => runner.id), rejected };
  };
  return { db, workspace, userId, runnerId, binding, profile, candidates };
}

test("a signed-in Google AI plan account lists its five models; a signed-out one lists none", async () => {
  const { db, workspace, userId, binding } = await fixture();
  const catalog = createRunnerModelCatalog({ store: db, now: () => NOW });
  const plan = async () =>
    (await catalog.read({ workspaceId: workspace.id, userId }))
      .find((entry) => entry.agent === "opencode")
      ?.models.map(({ id }) => id)
      .filter((id) => id.startsWith("google-ai-plan/"));
  expect(await plan()).toEqual(GOOGLE_AI_PLAN_MODELS);
  await db.transaction((q) =>
    signOutAgentAccountSteps(q, {
      workspaceId: workspace.id,
      accountId: binding.accountId,
      now: NOW,
    }),
  );
  expect((await plan()) ?? []).toEqual([]);
});

test("a Google AI plan account runs only Google AI plan models", async () => {
  const { candidates, runnerId } = await fixture();
  expect((await candidates(NOW)).ids).toEqual([runnerId]);
  expect((await candidates(NOW, "opencode/big-pickle")).rejected).toEqual([
    "model_not_offered: a Google AI plan account runs only Google AI plan models",
  ]);
  expect((await candidates(NOW, null as unknown as string)).ids).toEqual([runnerId]);
});

test("a reached allowance holds the account until its reset, or for 24 hours without one", async () => {
  const { db, workspace, binding, candidates, runnerId } = await fixture();
  const resetsAt = NOW + 60 * 60_000;
  const observe = (sourceId: string, at: number, reset: number | null) =>
    recordAccountObservation(db, {
      bindingId: binding.id,
      source: "result",
      sourceId,
      observedAt: at,
      now: at,
      state: "exhausted",
      resetsAt: reset,
    });
  const allowance = async (at: number) =>
    (await db.run((q) => agentAccountOverviewSteps(q, workspace.id, at))).find(
      (account) => account.id === binding.accountId,
    )?.allowance;
  expect(await allowance(NOW)).toEqual({ reached: false, resetsAt: null, recheckAt: null });
  await observe("turn-1", NOW, resetsAt);
  expect(await candidates(NOW + 1)).toEqual({
    ids: [],
    rejected: ["quota_cooldown: agent account quota cooldown"],
  });
  expect(await allowance(NOW + 1)).toEqual({
    reached: true,
    resetsAt,
    recheckAt: resetsAt + 60_000,
  });
  expect((await candidates(resetsAt + 60_001)).ids).toEqual([runnerId]);
  const later = resetsAt + 120_000;
  await observe("turn-2", later, null);
  expect((await allowance(later))?.recheckAt).toBe(later + 24 * 60 * 60_000);
  expect((await candidates(later + 23 * 60 * 60_000)).ids).toEqual([]);
});

test("a repository with google_ai_plan: false is never placed on a plan account", async () => {
  const { profile, candidates } = await fixture(false);
  expect(await candidates(NOW)).toEqual({
    ids: [],
    rejected: [
      "other: Google AI plan accounts run only items whose repository settings are stored",
    ],
  });
  await profile();
  expect((await candidates(NOW)).ids).toHaveLength(1);
  await profile({ google_ai_plan: false });
  expect(await candidates(NOW)).toEqual({
    ids: [],
    rejected: ["other: the repository refuses Google AI plan accounts"],
  });
});

test("an issue VM runs OpenCode only when its runner keeps the OpenCode home in memory", async () => {
  const { db, runnerId, binding, candidates } = await fixture();
  await seed(db, (q) => q.orm.update(q.t.runner).set({ isolation: "issue_vm" }));
  const report = (protocol: number) =>
    recordRunnerAccountCapability(
      db,
      runnerId,
      { protocol, bindings: [{ bindingId: binding.id, agent: "opencode" }] },
      NOW,
    );
  await report(RUNNER_OPENCODE_MEMORY_PROTOCOL - 1);
  expect(await candidates(NOW)).toEqual({
    ids: [],
    rejected: [
      "other: The issue VM runner is too old for OpenCode: it can't keep OpenCode's sign-in in memory only",
    ],
  });
  await report(RUNNER_OPENCODE_MEMORY_PROTOCOL);
  expect((await candidates(NOW)).ids).toEqual([runnerId]);
});
