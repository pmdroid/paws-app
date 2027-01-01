import { expect, test } from "bun:test";
import { FakeClock } from "../src/core";
import { inferenceModelSteps, JobLoop, modelsDevPricesSteps } from "../src/db";
import { createModelsDev, decodeCatalog } from "../packages/plugin-models-dev/src";
import {
  createModelPrices,
  createSharedCatalog,
  modelsDevPrices,
  registerModelPrices,
} from "../src/model-prices";
import type { InferenceModel, KeyProvider } from "../src/plugins";
import { startDashboardFixture } from "./dashboard-fixture";
import { createCodexProvider, createOpencodeProvider } from "./plugin-sources";
import { fakeInferenceProvider } from "../src/plugins";
import { describePglite, seed } from "./pglite-fixtures";

const document = {
  openai: {
    models: {
      "shared-model": { id: "shared-model", cost: { input: 2, output: 4, cache_read: 1 } },
      "no-cost": { id: "no-cost" },
    },
  },
  anthropic: {
    models: {
      "claude-sonnet-9": {
        id: "claude-sonnet-9",
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      },
    },
  },
};

const agents = () => [createCodexProvider(), createOpencodeProvider()];

test("models.dev prices only the exact model each agent plugin names", async () => {
  const seen = [
    { agent: "codex", model: "shared-model" },
    { agent: "codex", model: "no-cost" },
    { agent: "codex", model: "unlisted" },
    { agent: "opencode", model: "anthropic/claude-sonnet-9" },
    { agent: "opencode", model: "claude-sonnet-9" },
    { agent: "opencode", model: "constructor/toString" },
    { agent: "gone-agent", model: "shared-model" },
  ];
  const snapshot = await createSharedCatalog(() =>
    createModelsDev(async () => Response.json(document)),
  )();
  expect(modelsDevPrices(snapshot, agents(), seen)).toEqual([
    {
      agent: "codex",
      model: "shared-model",
      inputMicros: 2_000_000,
      cachedReadMicros: 1_000_000,
      cachedWriteMicros: null,
      outputMicros: 4_000_000,
    },
    {
      agent: "opencode",
      model: "anthropic/claude-sonnet-9",
      inputMicros: 3_000_000,
      cachedReadMicros: 300_000,
      cachedWriteMicros: 3_750_000,
      outputMicros: 15_000_000,
    },
  ]);
  expect(() => decodeCatalog({ openai: "changed" })).toThrow();
});

test("cost reads estimate unreported turns from models.dev and stay unknown when it is unreachable", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db, origin } = fixture;
    const day = new Date().toISOString().slice(0, 10);
    const turn = {
      workspaceId: "workspace",
      ownerUserId: "member",
      linearProjectId: "project",
      itemId: "PAS-1",
      agent: "codex",
      model: "shared-model",
      reported: true,
      observedAt: Date.parse(day),
    };
    await seed(db, (q) =>
      q.orm.insert(q.t.agentUsage).values([
        {
          ...turn,
          id: "estimate",
          commandId: "estimate",
          inputTokens: 10,
          cachedReadTokens: 20,
          cachedWriteTokens: 3,
          outputTokens: 5,
          thoughtTokens: 2,
          totalTokens: 38,
        },
        { ...turn, id: "empty", commandId: "empty" },
        {
          ...turn,
          id: "reported",
          commandId: "reported",
          agent: "claude",
          inputTokens: 500,
          costMicros: 7n,
          currency: "USD",
        },
        { ...turn, id: "eur", commandId: "eur", costMicros: 9n, currency: "EUR" },
        { ...turn, id: "agent", commandId: "agent", agent: "grok", inputTokens: 100 },
        { ...turn, id: "model", commandId: "model", model: "unlisted", inputTokens: 100 },
        { ...turn, id: "unknown", commandId: "unknown", model: null },
      ]),
    );
    const costs = async () => {
      const response = await fetch(`${origin}/api/costs?from=${day}&to=${day}&group=model`, {
        headers: { cookie: fixture.adminCookie },
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const unpriced = {
      total: {
        agent: {
          unreported: 5,
          costs: [
            { currency: "EUR", micros: 9, estimatedMicros: 0 },
            { currency: "USD", micros: 7, estimatedMicros: 0 },
          ],
        },
      },
    };

    const urls: string[] = [];
    let answer: () => Response = () => {
      throw new Error("models.dev is unreachable");
    };
    const prices = createModelPrices(db, {
      agents,
      catalog: createSharedCatalog(() =>
        createModelsDev(async (url) => {
          urls.push(url);
          return answer();
        }),
      ),
      now: () => 1_000,
    });
    expect(await prices.refresh()).toBe(0);
    expect(await db.run(modelsDevPricesSteps)).toEqual([]);
    expect(await costs()).toMatchObject(unpriced);

    answer = () => new Response("busy", { status: 503 });
    expect(await prices.refresh()).toBe(0);
    expect(await costs()).toMatchObject(unpriced);

    answer = () => Response.json(document);
    expect(await prices.refresh()).toBe(1);
    expect(urls).toEqual(Array(3).fill("https://models.dev/api.json"));
    expect(await db.run(modelsDevPricesSteps)).toEqual([
      {
        agent: "codex",
        model: "shared-model",
        inputMicros: 2_000_000,
        cachedReadMicros: 1_000_000,
        cachedWriteMicros: null,
        outputMicros: 4_000_000,
        fetchedAt: 1_000,
      },
    ]);
    // Why: 10 input at $2, 20 cached at $1, 3 cache writes at the input rate and 5 output at $4.
    const priced = {
      total: {
        agent: {
          unreported: 4,
          costs: [
            { currency: "EUR", micros: 9, estimatedMicros: 0 },
            { currency: "USD", micros: 73, estimatedMicros: 66 },
          ],
        },
      },
    };
    expect(await costs()).toMatchObject(priced);

    // Invariant: A later outage keeps the prices models.dev gave, never a made-up one.
    answer = () => {
      throw new Error("models.dev is unreachable");
    };
    expect(await prices.refresh()).toBe(0);
    expect(await costs()).toMatchObject(priced);
  } finally {
    await fixture.close();
  }
});

function provider(name: string, models: KeyProvider["models"]) {
  const base = fakeInferenceProvider();
  return { ...base, definition: { ...base.definition, name }, models };
}

const offer = (id: string, price: InferenceModel["price"]): InferenceModel => ({
  id,
  label: `Label of ${id}`,
  contextTokens: 200_000,
  tools: true,
  protocols: ["openai-responses", "openai-chat"],
  price,
});

const unreachable = () => Promise.reject(new Error("models.dev is unreachable"));

describePglite((connect) => {
  test("every start and refresh reads each provider's models, and one that failed keeps its last list", async () => {
    const { db, close } = await connect();
    let at = 1_000;
    const answers: Record<string, KeyProvider["models"]> = {
      first: async () => [
        offer("maker/large", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }),
        offer("maker/free", { input: 0, output: 0 }),
        offer("maker/open", null),
      ],
      second: async () => [offer("maker/large", { input: 6, output: 30 })],
    };
    const providers = ["first", "second"].map((name) =>
      provider(name, (signal) => answers[name]!(signal)),
    );
    const options = {
      agents,
      providers,
      providerLimitMs: 50,
      catalog: unreachable,
      now: () => at,
    };
    const start = async () => {
      const jobs = new JobLoop(db, new FakeClock(at));
      await registerModelPrices(db, jobs, options);
      await jobs.tick();
    };
    const read = (name: string, model: string) =>
      db.run((q) => inferenceModelSteps(q, name, model));

    await start();
    expect(await read("first", "maker/large")).toEqual({
      provider: "first",
      model: "maker/large",
      label: "Label of maker/large",
      contextTokens: 200_000,
      tools: true,
      protocols: ["openai-responses", "openai-chat"],
      inputMicros: 3_000_000,
      cachedReadMicros: 300_000,
      cachedWriteMicros: 3_750_000,
      outputMicros: 15_000_000,
      listed: true,
      fetchedAt: 1_000,
    });
    expect(await read("first", "maker/free")).toMatchObject({ inputMicros: 0, outputMicros: 0 });
    expect(await read("first", "maker/open")).toMatchObject({ inputMicros: null, listed: true });
    expect(await read("second", "maker/large")).toMatchObject({
      inputMicros: 6_000_000,
      cachedReadMicros: null,
    });
    expect(await read("second", "maker/free")).toBeUndefined();

    answers.first = async () => [offer("maker/large", { input: 4, output: 16 })];
    at = 2_000;
    await start();
    expect(await read("first", "maker/large")).toMatchObject({
      inputMicros: 4_000_000,
      cachedReadMicros: null,
      listed: true,
      fetchedAt: 2_000,
    });
    expect(await read("first", "maker/free")).toMatchObject({
      inputMicros: 0,
      listed: false,
      fetchedAt: 1_000,
    });

    const prices = createModelPrices(db, options);
    const failures: KeyProvider["models"][] = [
      () => Promise.reject(new Error("The provider is unreachable.")),
      () => {
        throw new Error("The provider is broken.");
      },
      async () => [],
      () => new Promise(() => undefined),
    ];
    const last = await read("first", "maker/large");
    for (const [index, failure] of failures.entries()) {
      answers.first = failure;
      answers.second = async () => [offer("maker/large", { input: index, output: index })];
      at += 1;
      await prices.refresh();
      expect(await read("first", "maker/large")).toEqual(last);
      expect(await read("second", "maker/large")).toMatchObject({
        inputMicros: index * 1_000_000,
        fetchedAt: at,
      });
    }

    answers.first = async () => [offer("maker/free", { input: 0, output: 0 })];
    await prices.refresh();
    expect(await read("first", "maker/large")).toEqual({ ...last!, listed: false });
    expect(await read("first", "maker/free")).toMatchObject({ listed: true, fetchedAt: at });
    await close();
  });
});

describePglite((connect) => {
  test("a provider whose first list failed is asked again within minutes, one with a list isn't", async () => {
    const { db, close } = await connect();
    const clock = new FakeClock(1_000);
    let up = false;
    let asked = 0;
    const jobs = new JobLoop(db, clock);
    await registerModelPrices(db, jobs, {
      agents,
      providers: [
        provider("late", async () => {
          asked += 1;
          if (!up) throw new Error("The provider is unreachable.");
          return [offer("maker/large", null)];
        }),
      ],
      catalog: unreachable,
      now: () => clock.now(),
    });
    const after = async (minutes: number) => {
      clock.advance(minutes * 60_000);
      await jobs.tick();
      return asked;
    };
    await jobs.tick();
    expect(asked).toBe(1);
    expect(await after(4)).toBe(1);
    expect(await after(1)).toBe(2);
    up = true;
    expect(await after(5)).toBe(3);
    expect(await db.run((q) => inferenceModelSteps(q, "late", "maker/large"))).toBeDefined();
    up = false;
    expect(await after(6 * 60 - 1)).toBe(3);
    expect(await after(1)).toBe(4);
    expect(await after(5)).toBe(4);
    await close();
  });
});

test("the price settings are gone", async () => {
  const fixture = await startDashboardFixture();
  try {
    for (const path of ["/api/settings/model-prices", "/api/settings/runner-prices"]) {
      const response = await fetch(fixture.origin + path, {
        headers: { cookie: fixture.adminCookie },
      });
      expect(response.status).toBe(404);
    }
  } finally {
    await fixture.close();
  }
});
