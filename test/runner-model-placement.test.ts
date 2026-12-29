import type { RunnerCommand } from "../src/runner-protocol";
import { afterEach, expect, test } from "bun:test";
import { eq, ne } from "drizzle-orm";
import {
  bindAgentAccount,
  createAgentAccount,
  listAgentBindings,
  getWorkItem,
  listItemHolds,
  recordAccountObservationSteps,
  recordRunnerAgentsSteps,
  latestModelCatalogSteps,
  saveAgentModelCatalog,
  runnerRejectionsLine,
  quotaCooldownLine,
  type Db,
} from "../src/db";
import {
  createRunnerPlacement,
  itemRunnerVerdictsSteps,
  resolveRunnerAccountSteps,
} from "../src/runner-placement";
import { reviewIndependenceFailure } from "../src/closeout-spec";
import { profilesProblem, type AgentProfile } from "../src/config";
import { repositoryProfileSteps } from "../src/runner-models";
import { createRunnerWork } from "../src/runner-work";
import { dispatch } from "../src/scheduler";
import { workspaceAdmission } from "./fake-workspace";
import { tempStore } from "./pglite";
import { inferenceModels } from "./inference-catalogue";
import {
  offerFixtureModels,
  reportFixtureBindings,
  seed,
  seedCredential,
  signInFixtureRunner,
} from "./pglite-fixtures";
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

test("reviewer and implementer turns refuse an unoffered Codex model", async () => {
  const { db, pair, queue } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await signInFixtureRunner(db, runnerId, "codex");
  await offerFixtureModels(db, runnerId, "codex", ["gpt-6.1-sol"]);
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  for (const role of ["reviewer", "implementer"] as const) {
    const rejections: unknown[] = [];
    expect(
      await placement.candidates({
        ...request,
        role,
        profile: { agent: "codex", model: MODEL },
        onRejected: (refusal) => void rejections.push(refusal),
      }),
    ).toEqual([]);
    expect(rejections).toContainEqual({
      runnerId,
      code: "model_not_offered",
      detail: `codex doesn't offer ${MODEL}`,
      models: ["gpt-6.1-sol"],
    });
  }
  const report = (version: string) =>
    db.run((q) =>
      recordRunnerAgentsSteps(q, runnerId, [{ agent: "codex", status: "current", version }], NOW),
    );
  await report("2.1.1");
  await offerFixtureModels(db, runnerId, "codex", [MODEL]);
  const reasons: string[] = [];
  const reviewer = {
    ...request,
    role: "reviewer",
    profile: { agent: "codex", model: MODEL },
    onRejected: ({ detail }: { detail: string }) => void reasons.push(detail),
  } as const;
  expect(await placement.candidates(reviewer)).toHaveLength(1);
  await report("2.13.0");
  expect(await placement.candidates(reviewer)).toEqual([]);
  expect(reasons).toEqual(["codex models are not probed yet on this runner"]);
  await offerFixtureModels(db, runnerId, "codex", [MODEL]);
  expect(await placement.candidates(reviewer)).toHaveLength(1);
});

test("a catalog probed under an older version counts as not probed", async () => {
  const { db, pair, queue } = await fixture();
  const runnerId = await pair("jose", 2, null);
  const report = (version: string) =>
    db.run((q) =>
      recordRunnerAgentsSteps(q, runnerId, [{ agent: "claude", status: "current", version }], NOW),
    );
  await report("0.115.0");
  await offer(db, runnerId, [MODEL]);
  await report("0.116.0");
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const rejected: { code: string; detail: string }[] = [];
  const candidates = () =>
    placement.candidates({ ...request, onRejected: (refusal) => void rejected.push(refusal) });
  expect(await candidates()).toEqual([]);
  expect(rejected).toEqual([
    expect.objectContaining({
      code: "model_not_offered",
      detail: "claude models are not probed yet on this runner",
    }),
  ]);
});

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
  expect(rejected).toContain(`${lagging}: claude doesn't offer ${MODEL}`);
  expect(rejected).toContain(`${empty}: claude models are not probed yet on this runner`);
  const wide = await createRunnerPlacement({ store: db, now: () => NOW }).candidates({
    ...request,
    profile: { agent: "claude", model: `${MODEL}[1m]` },
  });
  expect(wide).toEqual([]);
  await seed(db, (q) =>
    q.orm.update(q.t.workItem).set({ state: "verifying" }).where(eq(q.t.workItem.id, "item")),
  );
  const verifying = await createRunnerPlacement({ store: db, now: () => NOW }).candidates(request);
  expect(verifying.map((runner) => runner.id)).toEqual([current]);
});

test("with no runner offering the model the item waits queued, then starts once a catalog lists it", async () => {
  const { db, pair, queue } = await fixture();
  const runner = await pair("runner", 2, null);
  await offer(db, runner, ["gpt-6.1-sol"]);
  await queue("item");
  const pass = (now: number, role: "implementer" | "reviewer" = "implementer") =>
    dispatch(db, {
      now,
      admission: workspaceAdmission(db),
      itemRunners: (q, itemId) =>
        itemRunnerVerdictsSteps(q, db, { itemId, agent: "claude", model: MODEL, now, role }),
    });
  for (const role of ["implementer", "reviewer"] as const) {
    expect(await pass(NOW, role)).toEqual([]);
    expect(await listItemHolds(db)).toMatchObject([
      {
        itemId: "item",
        reason: "slot",
        blockers: [`No runner can take pmdroid/paws-app: runner: claude doesn't offer ${MODEL}`],
      },
    ]);
  }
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
  const pinned = await placement.candidates({ ...request, previousRunnerId: stale });
  expect(pinned.map((runner) => runner.id)).toEqual([other]);
  await offer(db, stale, [MODEL], NOW + 3_000);
  expect(await finish()).toMatchObject({ retryable: false, modelMissing: MODEL });
  const again = await placement.candidates(request);
  expect(again.map((runner) => runner.id).sort()).toEqual([other, stale].sort());
});

test("the hold names the first three runners and counts the rest", () => {
  expect(runnerRejectionsLine(["a: model", "b: offline", "c: model", "d: model"])).toBe(
    "No runner can take this item: a: model; b: offline; c: model; and 1 more",
  );
});

test("a quota cooldown names the usage limit and its reset ahead of an unoffered model", () => {
  const verdicts = (until: number | null) => ({
    repository: null,
    agent: "claude",
    agentLabel: "Claude",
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
        rejection: "claude doesn't offer opus",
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
      rejection: "claude doesn't offer opus",
      code: "model_not_offered" as const,
    })),
  };
  expect(quotaCooldownLine(unoffered)).toBeNull();
});

test("repository profiles need a signed-in runner with the model and effort probes", async () => {
  const { db, pair, queue, userId } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const model = "claude-opus-5-5";
  const profile = { agent: "claude" as const, model, effort: "high" };
  const select = (role: "implementer" | "reviewer", input = profile) =>
    db.run((q) => repositoryProfileSteps(q, placement, "item", role, input));
  expect(await select("implementer")).toContain("missing");
  await offer(db, runnerId, [model]);
  expect(await select("reviewer")).toContain("no matching probed effort");
  const header = await db.run((q) => latestModelCatalogSteps(q, runnerId, "claude"));
  await saveAgentModelCatalog(db, {
    agent: "claude",
    runnerId,
    userId,
    model,
    updatedAt: NOW,
    resultJson: JSON.stringify({ ...JSON.parse(header!), efforts: [{ id: "high", name: "High" }] }),
  });
  expect(await select("implementer")).toEqual(profile);
  expect(await select("reviewer", { ...profile, model: "opus" })).toEqual(profile);
});

test("a file's entry with a provider needs that provider's key, never a model a runner lists", async () => {
  const { db, workspace, pair, queue } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await signInFixtureRunner(db, runnerId, "opencode");
  await queue("item");
  const model = "maker/one";
  await seed(db, inferenceModels("north", { model }));
  await offerFixtureModels(db, runnerId, "opencode", [model]);
  const profile = { agent: "opencode" as const, provider: "north", model };
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const select = (chosen: AgentProfile = profile) =>
    db.run((q) => repositoryProfileSteps(q, placement, "item", "implementer", chosen));
  expect(await select()).toBe("no usable agent account for the model");
  const [plan] = await listAgentBindings(db, workspace.id).then((bindings) =>
    bindings.filter(({ agent }) => agent === "opencode"),
  );
  await seed(db, (q) =>
    q.orm
      .update(q.t.agentAccount)
      .set({ auth: "api_key", signInMethod: "north", routeRevision: 1 })
      .where(eq(q.t.agentAccount.id, plan!.accountId)),
  );
  await offerFixtureModels(db, runnerId, "opencode", []);
  expect(await select()).toEqual(profile);
  expect(await select({ agent: "opencode", model: null })).toBe("no usable agent account");
});

test("full Claude ids select and place against a catalog of aliases", async () => {
  const { db, pair, queue, userId, workspace } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await queue("item");
  await offer(db, runnerId, []);
  const header = JSON.parse((await db.run((q) => latestModelCatalogSteps(q, runnerId, "claude")))!);
  await saveAgentModelCatalog(db, {
    agent: "claude",
    runnerId,
    userId,
    model: "",
    updatedAt: NOW,
    resultJson: JSON.stringify({
      ...header,
      models: [
        { id: "default", name: "Opus 5.5" },
        { id: "opus", name: "Opus 5.5" },
        { id: "sonnet", name: "Sonnet 5.5" },
      ],
    }),
  });
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const select = (role: "implementer" | "reviewer", model: string) =>
    db.run((q) =>
      repositoryProfileSteps(q, placement, "item", role, { agent: "claude" as const, model }),
    );
  expect(await select("implementer", "claude-opus-5-5")).toEqual({
    agent: "claude",
    model: "claude-opus-5-5",
  });
  expect(await select("reviewer", "claude-sonnet-5-5")).toEqual({
    agent: "claude",
    model: "claude-sonnet-5-5",
  });
  expect(await select("implementer", "claude-opus-4-8")).toBe(
    "the model is missing from eligible runners' probed catalogs",
  );
  expect(await select("implementer", "opus")).toEqual({ agent: "claude", model: "opus" });
  expect(await select("reviewer", "sonnet")).toEqual({ agent: "claude", model: "sonnet" });
  const place = (model: string) =>
    placement.candidates({ ...request, profile: { agent: "claude", model } });
  expect((await place("claude-opus-5-5")).map(({ id }) => id)).toEqual([runnerId]);
  expect(await place("claude-opus-4-8")).toEqual([]);
  const work = createRunnerWork({
    store: db,
    eventKey: Buffer.alloc(32, 7),
    now: () => NOW,
  });
  const delivered = async (id: string, model: string) => {
    await work.enqueue({
      id,
      type: "probe",
      runnerId,
      workspaceId: workspace.id,
      issuedAt: NOW,
      expiresAt: NOW + 60_000,
      profile: { agent: "claude", model },
    });
    await seed(db, (q) => q.orm.delete(q.t.runnerCommand).where(ne(q.t.runnerCommand.id, id)));
    const [envelope] = await work.commands(runnerId);
    return (envelope!.payload as Extract<RunnerCommand, { type: "probe" }>).profile.model;
  };
  expect(await delivered("probe-full", "claude-opus-5-5")).toBe("opus");
  expect(await delivered("probe-alias", "sonnet")).toBe("sonnet");
  expect(await delivered("probe-missing", "claude-opus-4-8")).toBe("claude-opus-4-8");
});

const PROVIDER_CASES: {
  agent: "claude" | "codex" | "opencode";
  own?: string;
  routes: Record<string, { protocol: string; baseUrl: string }>;
}[] = [
  {
    agent: "claude",
    own: "anthropic",
    routes: { north: { protocol: "anthropic-messages", baseUrl: "https://north.example/api" } },
  },
  {
    agent: "codex",
    own: "openai",
    routes: {
      north: { protocol: "openai-responses", baseUrl: "https://north.example/api/v1" },
      south: { protocol: "openai-responses", baseUrl: "https://south.example/v1" },
    },
  },
  {
    agent: "opencode",
    routes: {
      anthropic: { protocol: "anthropic-messages", baseUrl: "https://anthropic.example" },
      north: { protocol: "anthropic-messages", baseUrl: "https://north.example/api" },
      south: { protocol: "openai-responses", baseUrl: "https://south.example/v1" },
    },
  },
];

test.each(PROVIDER_CASES)(
  "the file alone decides whether $agent works with its plan login or a provider's key",
  async ({ agent, own, routes }) => {
    const { db, workspace, userId, pair, queue } = await fixture();
    const runnerId = await pair("runner", 2, null);
    if (agent !== "claude") await signInFixtureRunner(db, runnerId, agent);
    await queue("item");
    const workspaceId = workspace.id;
    const native = (await listAgentBindings(db, workspaceId)).find((b) => b.agent === agent)!;
    const model = "maker/one";
    await seed(
      db,
      inferenceModels("anthropic", { model }),
      inferenceModels("north", { model }),
      inferenceModels("south", { model }),
    );
    const keys = new Map<string, string>();
    const bindings = new Map<string, string>();
    for (const [position, provider] of [...(own ? [own] : []), ...Object.keys(routes)].entries()) {
      const { id } = await createAgentAccount(db, {
        workspaceId,
        ownerUserId: userId,
        agent,
        now: NOW,
      });
      await seedCredential(db, id, agent, NOW);
      await seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ auth: "api_key", signInMethod: provider, routeRevision: 3, position })
          .where(eq(q.t.agentAccount.id, id)),
      );
      const binding = await bindAgentAccount(db, {
        workspaceId,
        userId,
        runnerId,
        accountId: id,
        now: NOW,
      });
      bindings.set(id, binding.id);
      keys.set(provider, id);
    }
    await reportFixtureBindings(db, workspaceId, runnerId, NOW);
    const fit = (provider?: string) =>
      db.run((q) =>
        resolveRunnerAccountSteps(q, { id: runnerId }, workspaceId, {
          agent,
          provider,
          model: provider === undefined || provider === own ? null : model,
          at: NOW,
          purpose: "work",
          requesterId: userId,
          catalog: false,
          preferredAccountId: native.accountId,
        }),
      );
    const placement = createRunnerPlacement({ store: db, now: () => NOW });
    const placed = async (provider: string) =>
      (await placement.candidates({ ...request, profile: { agent, provider, model } }))[0]?.account;

    expect(await fit()).toEqual({
      account: { accountId: native.accountId, bindingId: native.id, named: true },
      low: false,
    });
    const usePlan = (enabled: 0 | 1) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ enabled })
          .where(eq(q.t.agentAccount.id, native.accountId)),
      );
    if (own) {
      expect(await fit(own)).toMatchObject({ account: { accountId: native.accountId } });
      // Why: The key of the agent's own maker pays only while no plan login of the owner does.
      await usePlan(0);
      const found = await fit(own);
      expect(found).toMatchObject({ account: { accountId: keys.get(own) } });
      expect(found).not.toHaveProperty("account.route");
      await offerFixtureModels(db, runnerId, agent, [model]);
      for (const role of ["implementer", "reviewer"] as const) {
        const [candidate] = await placement.candidates({
          ...request,
          role,
          profile: { agent, provider: own, model },
        });
        expect(candidate?.account?.accountId).toBe(keys.get(own)!);
        expect(candidate?.account?.route).toBeUndefined();
      }
    }
    for (const [provider, target] of Object.entries(routes)) {
      const account = {
        accountId: keys.get(provider),
        route: { provider, model, revision: 3, ...target },
      };
      expect(await fit(provider)).toMatchObject({ account });
      expect(await placed(provider)).toMatchObject(account);
    }

    const observe = (state: "auth_required" | "exhausted" | "ok", accountId: string, at: number) =>
      db.transaction(function* (q) {
        const bindingId = bindings.get(accountId)!;
        const seen = {
          bindingId,
          source: "result",
          sourceId: `${state}-${at}`,
          observedAt: at,
          now: at,
        } as const;
        yield* recordAccountObservationSteps(
          q,
          state === "exhausted"
            ? { ...seen, state, resetsAt: NOW + 60_000 }
            : { ...seen, state, clears: ["quota", "auth"] },
        );
      });
    for (const [provider, id] of keys) {
      await observe("exhausted", id, NOW);
      // Why: The plan login that is off is refused too, so the key's own reason can come second.
      expect(JSON.stringify(await fit(provider))).toContain('"code":"exhausted"');
      await observe("ok", id, NOW + 1);
      await observe("auth_required", id, NOW + 2);
      expect(await fit(provider)).toHaveProperty("reason");
      await seed(db, (q) =>
        q.orm.update(q.t.agentAccount).set({ removedAt: NOW }).where(eq(q.t.agentAccount.id, id)),
      );
      expect(JSON.stringify(await fit(provider))).toContain('"code":"removed"');
      if (provider !== own) expect(await placed(provider)).toBeUndefined();
    }
    await usePlan(1);
    expect(await fit()).toMatchObject({ account: { accountId: native.accountId } });
  },
);

test("the file check, the choice of runner and the final check agree on which models are the same", async () => {
  const { db, pair, queue, userId } = await fixture();
  const runnerId = await pair("runner", 2, null);
  await queue("item");
  const placement = createRunnerPlacement({ store: db, now: () => NOW });
  const usage = {
    itemId: "item",
    commandId: "implementation",
    runnerId,
    ownerUserId: userId,
    role: "implementer",
    purpose: "work",
    startedAt: NOW - 2,
    endedAt: NOW - 1,
    outcome: "success",
  } as const;
  await seed(db, (q) => q.orm.insert(q.t.runnerExecutionUsage).values(usage));
  const independent = async (implementation: string, model: string) => {
    await seed(db, (q) =>
      q.orm.update(q.t.runnerExecutionUsage).set({ resolvedModel: implementation }),
    );
    await offer(db, runnerId, [model]);
    const rejected: string[] = [];
    const placed = await placement.candidates({
      ...request,
      role: "reviewer",
      profile: { agent: "claude", model },
      onRejected: ({ detail }) => rejected.push(detail),
    });
    if (!placed.length) expect(rejected).toEqual(["reviewer model matches implementation model"]);
    const file = profilesProblem({
      implementer: { agent: "opencode", model: implementation },
      reviewer: { agent: "claude", model },
    });
    const final = reviewIndependenceFailure(
      { differentSession: true, differentModel: true },
      { session: "author", provider: "openrouter", model: implementation },
      { session: "reviewer", provider: "anthropic", model },
    );
    return { file: !file, runner: placed.length === 1, final: !final };
  };
  const same = [
    ["anthropic/claude-sonnet-4.6", "claude-sonnet-4-6"],
    ["anthropic/claude-opus-4.6", "opus"],
    ["z-ai/glm-4.6:free", "z-ai/glm-4.6"],
    ["claude-haiku-4-5-20251001", "claude-haiku-4-5"],
    ["claude-opus-4-6[1m]", "claude-opus-4-6"],
    ["gpt-6.2-2026-08-06", "openai/gpt-6.2"],
    ["openai/gpt-6.2-sol-fast", "gpt-6.2-sol"],
    ["gpt-6.2-sol-free", "gpt-6.2-sol"],
    ["gpt-4-0613", "gpt-4"],
    ["claude-haiku-4-5-latest", "claude-haiku-4-5-20251001"],
    ["google/gemini-flash-latest", "google/gemini-2.5-flash"],
    ["mistral-large-latest", "mistral-large-2411"],
    ["openai/gpt-mini-latest", "openai/gpt-6.2-mini"],
    ["claude-haiku-4-5@20251001", "claude-haiku-4-5"],
    ["gpt-6.2-sol", "gpt-6.2-sol"],
  ] as const;
  const different = [
    ["anthropic/claude-sonnet-4.6", "gpt-6.2-sol"],
    ["gpt-6.2", "gpt-6.2-sol"],
    ["claude-sonnet-4-6", "claude-opus-4-6"],
    ["claude-sonnet-4-6", "opus"],
    ["google/gemini-flash-latest", "google/gemini-2.5-pro"],
    ["gpt-oss:20b", "gpt-oss:120b"],
  ] as const;
  for (const [pairs, answer] of [
    [same, false],
    [different, true],
  ] as const)
    for (const [a, b] of pairs)
      for (const [implementation, review] of [
        [a, b],
        [b, a],
      ] as const)
        expect({ implementation, review, ...(await independent(implementation, review)) }).toEqual({
          implementation,
          review,
          file: answer,
          runner: answer,
          final: answer,
        });
});
