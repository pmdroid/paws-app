import { expect, test } from "bun:test";
import { modelsDevPricesSteps } from "../src/db";
import { createModelPrices, modelsDevPrices } from "../src/model-prices";
import { startDashboardFixture } from "./dashboard-fixture";
import { createCodexProvider, createOpencodeProvider } from "./plugin-sources";
import { seed } from "./pglite-fixtures";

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

test("models.dev prices only the exact model each agent plugin names", () => {
  const seen = [
    { agent: "codex", model: "shared-model" },
    { agent: "codex", model: "no-cost" },
    { agent: "codex", model: "unlisted" },
    { agent: "opencode", model: "anthropic/claude-sonnet-9" },
    { agent: "opencode", model: "claude-sonnet-9" },
    { agent: "opencode", model: "constructor/toString" },
    { agent: "gone-agent", model: "shared-model" },
  ];
  expect(modelsDevPrices(document, agents(), seen)).toEqual([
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
  expect(() => modelsDevPrices({ openai: "changed" }, agents(), seen)).toThrow();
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
      fetch: async (url) => {
        urls.push(url);
        return answer();
      },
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
