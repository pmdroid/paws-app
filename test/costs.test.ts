import { expect, test } from "bun:test";
import { syncWorkspaceMember } from "../src/db";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

const day = "2026-12-02";
const observedAt = Date.parse(day);
const repository = "acme/paws";
const project = "shared";

type CostsResponse = {
  entries: { key: string | null }[];
  total: { agent: { turns: number }; runner: { micros: number } };
};

test("costs aggregate both ledgers with workspace and member visibility", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db, cookie, adminCookie, origin } = fixture;
    const turn = {
      workspaceId: "workspace",
      ownerUserId: "member",
      linearProjectId: project,
      itemId: "PAS-1",
      agent: "codex",
      repository,
      reported: true,
      observedAt,
    };
    const runner = {
      id: "runner",
      name: "Runner",
      workspaceId: "workspace",
      ownerUserId: "admin",
      status: "active",
      createdAt: 0,
    };
    const infra = {
      day,
      sourceId: "runner",
      kind: "runner" as const,
      linearProjectId: project,
      repository,
      itemId: "PAS-1",
      ownerUserId: "member",
      seconds: 10n,
      amountMicros: 500n,
    };
    await seed(db, (q) =>
      q.orm.insert(q.t.workspace).values({
        id: "foreign",
        linearOrganizationId: "foreign-org",
        name: "Foreign",
        createdAt: 0,
      }),
    );
    await syncWorkspaceMember(db, {
      workspaceId: "foreign",
      userId: "admin",
      role: "admin",
      active: true,
      teamIds: [],
      now: 0,
    });
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentUsage).values([
          { ...turn, id: "a", commandId: "a", currency: "USD", costMicros: 20n, inputTokens: 10 },
          {
            ...turn,
            id: "b",
            commandId: "b",
            currency: "EUR",
            costMicros: 30n,
            outputTokens: 12,
            ownerUserId: "admin",
            itemId: "PAS-2",
          },
          {
            ...turn,
            id: "c",
            commandId: "c",
            reported: false,
            ownerUserId: "admin",
            itemId: "PAS-3",
            linearProjectId: "other",
          },
          { ...turn, id: "d", commandId: "d", workspaceId: "foreign", inputTokens: 900 },
          {
            ...turn,
            id: "e",
            commandId: "e",
            observedAt: observedAt + 86_400_000,
            inputTokens: 900,
          },
        ]),
      (q) =>
        q.orm
          .insert(q.t.runner)
          .values([runner, { ...runner, id: "foreign-runner", workspaceId: "foreign" }]),
      (q) =>
        q.orm.insert(q.t.issueVm).values({
          id: "vm",
          itemId: "PAS-1",
          workspaceId: "workspace",
          memberUserId: "member",
          provider: "boat",
          state: "asleep",
          createdAt: 0,
          stateAt: 0,
        }),
      (q) => q.orm.insert(q.t.infraCostDay).values({ day }),
      (q) =>
        q.orm.insert(q.t.infraCost).values([
          infra,
          { ...infra, kind: "issue_vm", sourceId: "vm", seconds: 20n, amountMicros: 600n },
          {
            ...infra,
            itemId: null,
            ownerUserId: null,
            linearProjectId: null,
            repository: null,
            amountMicros: 700n,
          },
          { ...infra, sourceId: "foreign-runner", amountMicros: 900n },
        ]),
    );

    const request = (query: string, session: string = adminCookie) =>
      fetch(`${origin}/api/costs?from=${day}&to=${day}&${query}`, { headers: { cookie: session } });

    const byRepo = await request("group=repository");
    expect(byRepo.status).toBe(200);
    const repos = (await byRepo.json()) as CostsResponse;
    expect(repos.entries.find((entry) => entry.key === repository)).toMatchObject({
      agent: {
        inputTokens: 10,
        outputTokens: 12,
        turns: 3,
        unreported: 1,
        costs: [
          { currency: "EUR", micros: 30 },
          { currency: "USD", micros: 20 },
        ],
      },
      runner: { micros: 500, seconds: 10 },
      vm: { micros: 600, seconds: 20 },
    });
    expect(repos.total.runner.micros).toBe(1200);
    expect(repos.total.agent.turns).toBe(3);

    const items = (await (
      await request("group=item&member=admin", cookie)
    ).json()) as CostsResponse;
    expect(items.entries.map((entry) => entry.key)).toEqual(["PAS-1"]);

    const projects = (await (
      await request("group=project&item=PAS-1", cookie)
    ).json()) as CostsResponse;
    expect(projects.total.agent.turns).toBe(1);
    expect(projects.entries).toMatchObject([
      { key: project, agent: { turns: 1 } },
      { key: project, scope: "project", agent: { turns: 2 } },
    ]);

    const kinds = (await (await request("group=kind")).json()) as CostsResponse;
    expect(kinds.entries).toMatchObject([
      { key: "agent", agent: { turns: 3 } },
      { key: "runner", runner: { micros: 500 } },
      { key: "unused runner time", runner: { micros: 700 } },
      { key: "vm", vm: { micros: 600 } },
    ]);
    const runners = (await (await request("group=runner&runner=runner")).json()) as CostsResponse;
    expect(runners.entries.map((entry) => entry.key)).toEqual(["runner", "unused runner time"]);
    const days = (await (await request("")).json()) as CostsResponse;
    expect(days.entries.map((entry) => entry.key)).toEqual([day]);

    for (const group of ["member", "account", "runner"])
      expect((await request(`group=${group}`, cookie)).status).toBe(403);
    expect((await request("group=missing")).status).toBe(400);
    expect((await request("kind=missing")).status).toBe(400);
    expect((await request("group=day", "")).status).toBe(401);
    expect(
      (
        await fetch(`${origin}/api/costs?from=2025-01-01&to=${day}`, {
          headers: { cookie: adminCookie },
        })
      ).status,
    ).toBe(400);
  } finally {
    await fixture.close();
  }
});
