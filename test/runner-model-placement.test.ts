import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  getWorkItem,
  listItemHolds,
  latestModelCatalogSteps,
  saveAgentModelCatalog,
  noRunnerOffersLine,
  quotaCooldownLine,
  type Db,
  type PlacementRefusalCode,
} from "../src/db";
import { createRunnerPlacement, itemRunnerVerdictsSteps } from "../src/runner-placement";
import { repositoryProfileSteps } from "../src/runner-models";
import { parseRepositoryConfig, resolveRepositorySettings } from "../src/repository-config";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { offerFixtureModels, seed, signInFixtureRunner } from "./pglite-fixtures";
import { workspaceWithRunners, NOW } from "./runner-slot-fixture";

const MODEL = "gpt-6.2-sol";
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function fixture() {
  const store = await tempStore();
  close = store.close;
  const { db } = store;
  const runners = await workspaceWithRunners(db);
  return { db, ...runners };
}

const offer = (db: Db, runnerId: string, models: string[], at = NOW) =>
  offerFixtureModels(db, runnerId, "claude", models, at);

const request = {
  itemId: "item",
  profile: { agent: "claude" as const, model: MODEL },
  role: "implementer" as const,
  purpose: "work" as const,
};

test("a turn goes only to the runner whose catalog lists the selected model", async () => {
  const { db, pair, queue } = await fixture();
  const lagging = await pair("lagging", 2, null);
  const current = await pair("current", 2, null);
  const empty = await pair("empty", 2, null);
  await offer(db, lagging, ["gpt-6.1-sol"]);
  await offer(db, current, ["gpt-6.1-sol", MODEL]);
  await queue("item");
  const rejected: string[] = [];
  const offered = await createRunnerPlacement({ store: db, now: () => NOW }).candidates({
    ...request,
    onRejected: ({ runnerId, detail }) => rejected.push(`${runnerId}: ${detail}`),
  });
  expect(offered.map((runner) => runner.id)).toEqual([current]);
  expect(rejected).toContain(`${lagging}: claude does not offer ${MODEL}`);
  expect(rejected).toContain(`${empty}: claude does not offer ${MODEL}`);
  const wide = await createRunnerPlacement({ store: db, now: () => NOW }).candidates({
    ...request,
    profile: { agent: "claude", model: `${MODEL}[1m]` },
  });
  expect(wide).toEqual([]);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, "item")),
  );
  const verifying = await createRunnerPlacement({ store: db, now: () => NOW }).candidates(request);
  expect(verifying.map((runner) => runner.id).sort()).toEqual([current, empty, lagging].sort());
});

test("with no runner offering the model the item waits queued, then starts once a catalog lists it", async () => {
  const { db, pair, queue } = await fixture();
  const runner = await pair("runner", 2, null);
  await offer(db, runner, ["gpt-6.1-sol"]);
  await queue("item");
  const pass = (now: number) =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) =>
        itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", model: MODEL, now }),
    });
  expect(await pass(NOW)).toEqual([]);
  expect(await listItemHolds(db)).toMatchObject([
    { itemId: "item", reason: "slot", blockers: [`No runner offers claude ${MODEL}`] },
  ]);
  expect((await getWorkItem(db, "item"))?.state).toBe("queued");
  await offer(db, runner, ["gpt-6.1-sol", MODEL], NOW + 1);
  expect(await pass(NOW + 1)).toEqual(["item"]);
  expect(await listItemHolds(db)).toEqual([]);
});

test("a turn whose agent does not advertise the model drops it from that runner's catalog", async () => {
  const { db, pair, queue, userId } = await fixture();
  const stale = await pair("stale", 2, null);
  const other = await pair("other", 2, null);
  await offer(db, stale, [MODEL]);
  await offer(db, other, [MODEL]);
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  await seed(db, (q) =>
    q.orm.insert(q.t.runnerExecutionUsage).values({
      commandId: "turn",
      runnerId: stale,
      ownerUserId: userId,
      itemId: "item",
      agent: "claude",
      model: MODEL,
      role: "implementer",
      purpose: "work",
      startedAt: NOW,
    }),
  );
  const finish = () =>
    db.transaction((q) =>
      placement.finishedSteps(q, {
        commandId: "turn",
        runnerId: stale,
        profile: request.profile,
        result: {
          executionId: "01M5GCQ27RE0YMKT767K0P3451",
          commandId: "turn",
          role: "implementer",
          stopReason: "error",
          timedOut: false,
          cancelled: false,
          authRequired: false,
          agentExited: true,
          errorMessage: `Run failed during agent: Agent does not advertise model ${MODEL}.`,
        },
        finishedAt: NOW + 2_000,
      }),
    );
  expect(await finish()).toMatchObject({ retryable: false, modelMissing: MODEL });
  const offered = await placement.candidates(request);
  expect(offered.map((runner) => runner.id)).toEqual([other]);
  const pinned = await placement.candidates({ ...request, pinnedRunnerId: stale });
  expect(pinned.map((runner) => runner.id)).toEqual([other]);
  await offer(db, stale, [MODEL], NOW + 3_000);
  expect(await finish()).toMatchObject({ retryable: false, modelMissing: MODEL });
  const again = await placement.candidates(request);
  expect(again.map((runner) => runner.id).sort()).toEqual([other, stale].sort());
});

test("the model wait reason shows past an offline runner but not past an eligible one", () => {
  const line = (rejection: string | null, code?: PlacementRefusalCode) =>
    noRunnerOffersLine({
      repository: null,
      agent: "claude",
      model: MODEL,
      runners: [
        {
          hostConfig: null,
          id: "a",
          name: "a",
          rejection: `claude does not offer ${MODEL}`,
          code: "model_not_offered",
        },
        { hostConfig: null, id: "b", name: "b", rejection, ...(code ? { code } : {}) },
      ],
    });
  expect(line("offline", "offline")).toBe(`No runner offers claude ${MODEL}`);
  expect(line(null)).toBeNull();
  expect(line("every slot is taken", "no_free_capacity")).toBeNull();
  expect(line("no free capacity", "other")).toBe(`No runner offers claude ${MODEL}`);
});

test("a quota cooldown names the usage limit and its reset ahead of an unoffered model", () => {
  const verdicts = (until: number | null) => ({
    repository: null,
    agent: "claude",
    model: "opus",
    runners: [
      {
        hostConfig: null,
        id: "a",
        name: "hetzner-01",
        rejection: "agent account quota cooldown",
        cooldown: { account: "Claude Max", until },
      },
      {
        hostConfig: null,
        id: "b",
        name: "hetzner-02",
        rejection: "claude does not offer opus",
        code: "model_not_offered" as const,
      },
    ],
  });
  expect(quotaCooldownLine(verdicts(Date.parse("2026-11-30T04:00:00Z")))).toBe(
    "Claude usage limit reached until Mon 30 Nov 04:00 UTC",
  );
  expect(quotaCooldownLine(verdicts(null))).toBe("Claude usage limit reached");
  const unoffered = {
    ...verdicts(null),
    runners: verdicts(null).runners.map((runner) => ({
      hostConfig: null,
      id: runner.id,
      name: runner.name,
      rejection: "claude does not offer opus",
      code: "model_not_offered" as const,
    })),
  };
  expect(quotaCooldownLine(unoffered)).toBeNull();
  expect(noRunnerOffersLine(unoffered)).toBe("No runner offers claude opus");
});

test("repository profiles need a signed-in runner with the model and effort probes", async () => {
  const { db, pair, queue, userId } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const profile = { agent: "claude" as const, model: MODEL, effort: "high" };
  const select = (role: "implementer" | "reviewer", input = profile) =>
    db.run((q) => repositoryProfileSteps(q, placement, "item", role, input));
  expect(await select("implementer")).toContain("missing");
  await offer(db, runnerId, [MODEL]);
  expect(await select("reviewer")).toContain("no matching probed effort");
  const header = await db.run((q) => latestModelCatalogSteps(q, runnerId, "claude"));
  await saveAgentModelCatalog(db, {
    agent: "claude",
    runnerId,
    userId,
    model: MODEL,
    updatedAt: NOW,
    resultJson: JSON.stringify({ ...JSON.parse(header!), efforts: [{ id: "high", name: "High" }] }),
  });
  expect(await select("implementer")).toEqual(profile);
  expect(await select("reviewer", { ...profile, model: "sol" })).toEqual(profile);
  const file = parseRepositoryConfig("version: 1\nagents: { allowed: [codex] }\n");
  const { agents } = resolveRepositorySettings(file, {
    agents: { allowedAgents: ["claude"], allowedModels: null, maxEffort: null, reviewer: null },
  });
  expect(
    await db.run((q) =>
      repositoryProfileSteps(q, placement, "item", "implementer", profile, undefined, agents),
    ),
  ).toBe("not allowed for this repository");
});

test("an OpenRouter OpenCode model places only on an API-key account, without a probe listing it", async () => {
  const { db, pair, queue } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await signInFixtureRunner(db, runnerId, "opencode");
  await offerFixtureModels(db, runnerId, "opencode", ["opencode-go/deepseek-v4-pro"]);
  await queue("item");
  const model = "openrouter/qwen/qwen3-coder";
  const input = { ...request, profile: { agent: "opencode" as const, model } };
  let apiKey = false;
  const placement = createRunnerPlacement({
    store: db,
    now: () => NOW,
    *apiKeySteps() {
      yield* [];
      return apiKey;
    },
  });
  const rejected: string[] = [];
  const onRejected = ({ detail }: { detail: string }) => void rejected.push(detail);
  expect(await placement.candidates({ ...input, onRejected })).toEqual([]);
  expect(rejected).toContain("OpenRouter models need an API-key account");
  const profile = { agent: "opencode" as const, model };
  const select = (allowedModels?: string[]) =>
    db.run((q) =>
      repositoryProfileSteps(q, placement, "item", "implementer", profile, undefined, {
        allowedAgents: null,
        allowedModels: allowedModels ? { opencode: allowedModels } : null,
        maxEffort: null,
        reviewer: null,
      }),
    );
  expect(await select()).toBe("no usable agent account for the model");
  apiKey = true;
  expect((await placement.candidates(input)).map((runner) => runner.id)).toEqual([runnerId]);
  expect(await select()).toEqual(profile);
  expect(await select([model])).toEqual(profile);
  expect(await select(["openrouter/other/model"])).toBe("not allowed for this repository");
  expect(await createRunnerPlacement({ store: db, now: () => NOW }).candidates(input)).toEqual([]);
});
