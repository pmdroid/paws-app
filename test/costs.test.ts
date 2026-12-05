import { expect, test } from "bun:test";
import { ulid } from "../src/core";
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
    const itemId = ulid();
    const earlierItemId = ulid();
    const otherMemberItemId = ulid();
    const otherProjectItemId = ulid();
    const foreignItemId = ulid();
    const turn = {
      workspaceId: "workspace",
      ownerUserId: "member",
      linearProjectId: project,
      itemId,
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
      itemId,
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
        q.orm.insert(q.t.workItem).values(
          [
            { id: itemId, identifier: "PAS-1", issueId: "issue-1" },
            { id: earlierItemId, identifier: "PAS-1", issueId: "issue-1" },
            { id: otherMemberItemId, identifier: "PAS-2", issueId: "issue-2" },
            { id: otherProjectItemId, identifier: "PAS-3", issueId: "issue-3" },
            { id: foreignItemId, identifier: "PAS-1", issueId: "foreign-issue-1" },
          ].map(({ id, identifier, issueId }) => ({
            id,
            delegationId: id,
            linearIssueId: issueId,
            linearIdentifier: identifier,
            title: identifier,
            state: id === earlierItemId ? "completed" : "queued",
            branchName: `paws/${id}`,
            position: 0,
            createdAt: id === earlierItemId ? observedAt - 86_400_000 : observedAt,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.agentUsage).values([
          { ...turn, id: "a", commandId: "a", currency: "USD", costMicros: 20n, inputTokens: 10 },
          {
            ...turn,
            id: "earlier",
            commandId: "earlier",
            itemId: earlierItemId,
            currency: "USD",
            costMicros: 5n,
            inputTokens: 7,
          },
          {
            ...turn,
            id: "b",
            commandId: "b",
            currency: "EUR",
            costMicros: 30n,
            outputTokens: 12,
            ownerUserId: "admin",
            itemId: otherMemberItemId,
          },
          {
            ...turn,
            id: "c",
            commandId: "c",
            reported: false,
            ownerUserId: "admin",
            itemId: otherProjectItemId,
            linearProjectId: "other",
          },
          {
            ...turn,
            id: "d",
            commandId: "d",
            workspaceId: "foreign",
            itemId: foreignItemId,
            inputTokens: 900,
          },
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
          itemId,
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
          { ...infra, itemId: earlierItemId, seconds: 2n, amountMicros: 100n },
          { ...infra, kind: "issue_vm", sourceId: "vm", seconds: 20n, amountMicros: 600n },
          {
            ...infra,
            itemId: null,
            ownerUserId: null,
            linearProjectId: null,
            repository: null,
            amountMicros: 700n,
          },
          { ...infra, itemId: foreignItemId, sourceId: "foreign-runner", amountMicros: 900n },
        ]),
    );

    const request = (query: string, session: string = adminCookie) =>
      fetch(`${origin}/api/costs?from=${day}&to=${day}&${query}`, { headers: { cookie: session } });

    const byRepo = await request("group=repository");
    expect(byRepo.status).toBe(200);
    const repos = (await byRepo.json()) as CostsResponse;
    expect(repos.entries.find((entry) => entry.key === repository)).toMatchObject({
      agent: {
        inputTokens: 17,
        outputTokens: 12,
        turns: 4,
        unreported: 1,
        costs: [
          { currency: "EUR", micros: 30 },
          { currency: "USD", micros: 25 },
        ],
      },
      runner: { micros: 600, seconds: 12 },
      vm: { micros: 600, seconds: 20 },
    });
    expect(repos.total.runner.micros).toBe(1300);
    expect(repos.total.agent.turns).toBe(4);

    const items = (await (
      await request("group=item&member=admin", cookie)
    ).json()) as CostsResponse;
    expect(items.entries.map((entry) => entry.key)).toEqual(["PAS-1"]);

    const byItem = (await (await request("group=item")).json()) as CostsResponse;
    expect(byItem.entries.map(({ key }) => key)).toEqual([
      "PAS-1",
      "PAS-2",
      "PAS-3",
      "unused runner time",
    ]);

    const issue = (await (await request("group=item&item=PAS-1", cookie)).json()) as CostsResponse;
    expect(issue.entries).toMatchObject([
      {
        key: "PAS-1",
        agent: { inputTokens: 17, turns: 2, costs: [{ currency: "USD", micros: 25 }] },
        runner: { micros: 600, seconds: 12 },
        vm: { micros: 600, seconds: 20 },
      },
    ]);
    expect(issue.total.agent.turns).toBe(2);
    expect(issue.total.runner.micros).toBe(600);

    const byUlid = (await (await request(`group=item&item=${itemId}`)).json()) as CostsResponse;
    expect(byUlid.entries).toMatchObject([{ key: "PAS-1", agent: { turns: 1 } }]);

    const unknown = (await (await request("group=item&item=PAS-404")).json()) as CostsResponse;
    expect(unknown.entries).toEqual([]);
    expect(unknown.total.agent.turns).toBe(0);

    const projects = (await (
      await request("group=project&item=PAS-1", cookie)
    ).json()) as CostsResponse;
    expect(projects.total.agent.turns).toBe(2);
    expect(projects.entries).toMatchObject([
      { key: project, agent: { turns: 2 } },
      { key: project, scope: "project", agent: { turns: 3 } },
    ]);

    const kinds = (await (await request("group=kind")).json()) as CostsResponse;
    expect(kinds.entries).toMatchObject([
      { key: "agent", agent: { turns: 4 } },
      { key: "runner", runner: { micros: 600 } },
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
