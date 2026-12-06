import { expect, test } from "bun:test";
import { MODEL_PRICES_PATH } from "../src/infra-costs";
import { issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

test("workspace admins price seen models and cost reads reprice historical turns", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db, origin } = fixture;
    const admin = await issueWorkspaceSession(db, {
      userId: "admin",
      workspaceId: "workspace",
      now: Date.now(),
    });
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
    const rate = {
      agent: turn.agent,
      model: turn.model,
      inputMicros: 2_000_000,
      cachedReadMicros: 1_000_000,
      cachedWriteMicros: null,
      outputMicros: 4_000_000,
    };
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.workspace).values({
          id: "foreign",
          linearOrganizationId: "foreign-org",
          name: "Foreign",
          createdAt: 0,
        }),
      (q) =>
        q.orm.insert(q.t.modelPrice).values({
          ...rate,
          workspaceId: "foreign",
          model: "unpriced",
        }),
      (q) =>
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
          { ...turn, id: "model", commandId: "model", model: "unpriced", inputTokens: 100 },
          { ...turn, id: "unknown", commandId: "unknown", model: null },
          {
            ...turn,
            id: "foreign",
            commandId: "foreign",
            workspaceId: "foreign",
            model: "foreign-model",
          },
        ]),
    );
    const request = (price?: unknown, member = false, csrf = true) =>
      fetch(origin + MODEL_PRICES_PATH, {
        method: price === undefined ? "GET" : "PUT",
        headers: {
          cookie: member ? fixture.cookie : `${WORKSPACE_COOKIE}=${admin.token}`,
          "x-paws-csrf": member ? fixture.csrfToken : csrf ? admin.session.csrfToken : "",
          origin,
        },
        body: price === undefined ? null : JSON.stringify(price),
      });
    const costs = async (group: string) => {
      const response = await fetch(`${origin}/api/costs?from=${day}&to=${day}&group=${group}`, {
        headers: { cookie: fixture.adminCookie },
      });
      expect(response.status).toBe(200);
      return response.json();
    };

    expect((await request(rate, true)).status).toBe(403);
    expect((await request(undefined, true)).status).toBe(403);
    expect((await request(rate, false, false)).status).toBe(403);
    for (const inputMicros of [-1, 0.5])
      expect((await request({ ...rate, inputMicros })).status).toBe(400);
    const seenModels = [
      { agent: "claude", model: turn.model },
      { agent: "codex", model: turn.model },
      { agent: "codex", model: "unpriced" },
      { agent: "grok", model: turn.model },
    ];
    expect(await (await request()).json()).toEqual({ prices: [], seenModels });
    expect(await costs("model")).toMatchObject({
      total: {
        agent: {
          unreported: 5,
          costs: [
            { currency: "EUR", micros: 9, estimatedMicros: 0 },
            { currency: "USD", micros: 7, estimatedMicros: 0 },
          ],
        },
      },
    });

    const claudeRate = { ...rate, agent: "claude" };
    for (const price of [rate, claudeRate]) {
      const response = await request(price);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(price);
    }
    expect(await (await request()).json()).toEqual({ prices: [claudeRate, rate], seenModels });

    const split = { paidMicros: 0, includedMicros: 0 };
    const amounts = [
      { currency: "EUR", micros: 9, estimatedMicros: 0, ...split, unknownMicros: 9 },
      { currency: "USD", micros: 73, estimatedMicros: 66, ...split, unknownMicros: 73 },
    ];
    for (const [group, key] of [
      ["member", "member"],
      ["project", "project"],
      ["model", turn.model],
      ["item", "PAS-1"],
    ] as const) {
      expect(await costs(group)).toMatchObject({
        total: { agent: { unreported: 4, costs: amounts } },
        entries: expect.arrayContaining([
          expect.objectContaining({ key, agent: expect.objectContaining({ costs: amounts }) }),
        ]),
      });
    }

    expect((await request({ ...rate, cachedWriteMicros: 6_000_000 })).status).toBe(200);
    expect(await costs("model")).toMatchObject({
      total: {
        agent: {
          costs: [
            { currency: "EUR", micros: 9, estimatedMicros: 0 },
            { currency: "USD", micros: 85, estimatedMicros: 78 },
          ],
        },
      },
    });
  } finally {
    await fixture.close();
  }
});
