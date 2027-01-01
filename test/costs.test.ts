import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ulid } from "../src/core";
import { syncWorkspaceMember } from "../src/db";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

const day = "2026-12-02";
const observedAt = Date.parse(day);
const repository = "acme/paws";
const project = "shared";
const projectName = "Shared project";

type CostsResponse = {
  entries: { key: string | null; label: string | null }[];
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
      linearProjectName: projectName,
      accountId: "account",
      itemId,
      agent: "codex",
      repository,
      reported: true,
      billing: "pay_per_use" as const,
      observedAt,
    };
    const runner = {
      id: "runner",
      name: "Runner",
      workspaceId: "workspace",
      ownerUserId: "admin",
      status: "active" as const,
      createdAt: 0,
    };
    const infra = {
      day,
      sourceId: "runner",
      kind: "runner" as const,
      linearProjectId: project,
      linearProjectName: projectName,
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
        q.orm
          .update(q.t.workspaceUser)
          .set({ name: "Ada" })
          .where(eq(q.t.workspaceUser.id, "member")),
      (q) =>
        q.orm.update(q.t.workspaceUser).set({ name: "" }).where(eq(q.t.workspaceUser.id, "admin")),
      (q) =>
        q.orm.insert(q.t.agentAccount).values({
          id: "account",
          label: "account",
          ownerUserId: "member",
          agent: "codex",
          workspaceId: "workspace",
          createdAt: 0,
          updatedAt: 0,
        }),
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
            title:
              id === earlierItemId
                ? "Old title"
                : id === foreignItemId
                  ? "Foreign title"
                  : `Issue ${identifier}`,
            state: id === earlierItemId ? ("completed" as const) : ("queued" as const),
            branchName: `paws/${id}`,
            position: 0,
            createdAt: observedAt + (id === earlierItemId ? -1 : id === foreignItemId ? 1 : 0),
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
            ownerUserId: null,
            itemId: otherProjectItemId,
            linearProjectId: null,
            linearProjectName: null,
          },
          {
            ...turn,
            id: "helper",
            commandId: "helper",
            itemId: null,
            ownerUserId: null,
            linearProjectId: null,
            linearProjectName: null,
            repository: null,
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
            linearProjectName: null,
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
      label: null,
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
    expect(repos.total.agent.turns).toBe(5);

    const members = (await (await request("group=member")).json()) as CostsResponse;
    expect(members.entries).toMatchObject([
      { key: null, label: null, agent: { turns: 1 } },
      { key: "admin", label: "a@x.test" },
      { key: "member", label: "Ada" },
      { key: "system", label: "System", agent: { turns: 1 } },
    ]);
    const accounts = (await (
      await request("group=account&account=account")
    ).json()) as CostsResponse;
    expect(accounts.entries).toMatchObject([{ key: "account", label: "Codex · Ada" }]);

    const items = (await (
      await request("group=item&member=admin", cookie)
    ).json()) as CostsResponse;
    expect(items.entries.map((entry) => entry.key)).toEqual(["PAS-1"]);

    const byItem = (await (await request("group=item")).json()) as CostsResponse;
    expect(byItem.entries.map(({ key }) => key)).toEqual([
      "PAS-1",
      "PAS-2",
      "PAS-3",
      "system",
      "unused runner time",
    ]);

    const issue = (await (await request("group=item&item=PAS-1", cookie)).json()) as CostsResponse;
    expect(issue.entries).toMatchObject([
      {
        key: "PAS-1",
        label: "Issue PAS-1",
        agent: { inputTokens: 17, turns: 2, costs: [{ currency: "USD", micros: 25 }] },
        runner: { micros: 600, seconds: 12 },
        vm: { micros: 600, seconds: 20 },
      },
    ]);
    expect(issue.total.agent.turns).toBe(2);
    expect(issue.total.runner.micros).toBe(600);

    const byUlid = (await (
      await request(`group=item&item=${earlierItemId}`)
    ).json()) as CostsResponse;
    expect(byUlid.entries).toMatchObject([
      { key: "PAS-1", label: "Issue PAS-1", agent: { turns: 1 } },
    ]);
    const system = (await (await request("group=item&item=system")).json()) as CostsResponse;
    expect(system.entries).toMatchObject([{ key: "system", label: "System", agent: { turns: 1 } }]);

    const unknown = (await (await request("group=item&item=PAS-404")).json()) as CostsResponse;
    expect(unknown.entries).toEqual([]);
    expect(unknown.total.agent.turns).toBe(0);

    const allProjects = (await (await request("group=project")).json()) as CostsResponse;
    expect(allProjects.entries).toMatchObject([
      { key: null, label: null, agent: { turns: 1 } },
      { key: project, label: projectName, agent: { turns: 3 } },
      { key: "system", label: "System", agent: { turns: 1 } },
    ]);
    const vmProjects = (await (await request("group=project&kind=vm")).json()) as CostsResponse;
    expect(vmProjects.entries).toMatchObject([{ key: project, label: projectName }]);
    const projects = (await (await request("group=project", cookie)).json()) as CostsResponse;
    expect(projects.total.agent.turns).toBe(2);
    expect(projects.entries).toMatchObject([
      { key: project, label: projectName, agent: { turns: 2 } },
    ]);

    const kinds = (await (await request("group=kind")).json()) as CostsResponse;
    expect(kinds.entries).toMatchObject([
      { key: "agent", agent: { turns: 5 } },
      { key: "runner", runner: { micros: 600 } },
      { key: "unused runner time", runner: { micros: 700 } },
      { key: "vm", vm: { micros: 600 } },
    ]);
    const runners = (await (await request("group=runner&runner=runner")).json()) as CostsResponse;
    expect(runners.entries).toMatchObject([
      { key: "runner", label: "Runner" },
      { key: "unused runner time", label: null },
    ]);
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

    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentUsage).values({
          ...turn,
          id: "included-only",
          commandId: "included-only",
          itemId: otherProjectItemId,
          linearProjectId: "included-only",
          billing: "included",
        }),
      (q) =>
        q.orm.insert(q.t.infraCost).values({
          ...infra,
          itemId: otherProjectItemId,
          linearProjectId: "included-only",
          ownerUserId: "admin",
        }),
    );
    for (const billing of ["all", "paid"]) {
      const response = await request(
        `group=project&project=included-only&billing=${billing}`,
        cookie,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        billing: "paid",
        entries: [],
        total: { agent: { turns: 0 }, runner: { micros: 0 }, vm: { micros: 0 } },
      });
    }
    const own = async (query: string) => {
      const response = await request(query, cookie);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.status).toBe(200);
      const result = (await response.json()) as CostsResponse;
      expect(result).toMatchObject({ billing: "paid" });
      return result;
    };
    const reports = async () =>
      Promise.all(
        ["day", "project", "repository", "agent", "model", "item", "kind"].map((group) =>
          own("group=" + group + "&billing=all&member=admin&workspaceId=workspace"),
        ),
      );
    expect((await request("workspaceId=foreign", cookie)).status).toBe(403);
    const before = await reports();
    await seed(
      db,
      (q) =>
        q.orm.update(q.t.workItem).set({ ownerUserId: "admin" }).where(eq(q.t.workItem.id, itemId)),
      (q) =>
        q.orm.insert(q.t.agentUsage).values({
          ...turn,
          id: "second-owner",
          commandId: "second-owner",
          ownerUserId: "admin",
          costMicros: 99000n,
          currency: "USD",
        }),
      (q) =>
        q.orm.insert(q.t.infraCost).values({
          ...infra,
          itemId: otherMemberItemId,
          ownerUserId: "admin",
          amountMicros: 98000n,
        }),
    );
    expect(await reports()).toEqual(before);
    for (const item of ["PAS-2", otherMemberItemId, foreignItemId]) {
      expect(await own("group=project&item=" + item)).toMatchObject({
        entries: [],
        total: { agent: { turns: 0 }, runner: { micros: 0 }, vm: { micros: 0 } },
      });
    }
    const paid = (await (await request("group=member&billing=paid")).json()) as CostsResponse;
    expect(paid.entries.find((row) => row.key === "member")).toMatchObject(projects.total);
    expect(paid.total).toMatchObject({
      agent: { turns: 6 },
      runner: { micros: 99800 },
      vm: { micros: 600 },
    });
  } finally {
    await fixture.close();
  }
});

test("costs filter agent usage to paid billing on request", async () => {
  const fixture = await startDashboardFixture();
  try {
    const { db, adminCookie, origin } = fixture;
    const turn = { workspaceId: "workspace", agent: "codex", reported: true, observedAt };
    const rows = [
      ["included", 1n],
      ["extra_usage", 10n],
      ["pay_per_use", 100n],
      [null, 1000n],
    ] as const;
    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.agentUsage).values(
          rows.map(([billing, costMicros], index) => ({
            ...turn,
            id: `turn-${index}`,
            commandId: `turn-${index}`,
            billing,
            currency: "USD",
            costMicros,
            inputTokens: Number(costMicros),
          })),
        ),
      (q) =>
        q.orm.insert(q.t.runner).values({
          id: "runner",
          name: "Runner",
          workspaceId: "workspace",
          ownerUserId: "admin",
          status: "active",
          createdAt: 0,
        }),
      (q) => q.orm.insert(q.t.infraCostDay).values({ day }),
      (q) =>
        q.orm.insert(q.t.infraCost).values({
          day,
          sourceId: "runner",
          kind: "runner",
          seconds: 10n,
          amountMicros: 500n,
        }),
    );
    const request = (query: string) =>
      fetch(`${origin}/api/costs?from=${day}&to=${day}&group=kind${query}`, {
        headers: { cookie: adminCookie },
      });
    type Totals = {
      billing: string;
      total: {
        agent: { inputTokens: number; turns: number; costs: Record<string, unknown>[] };
        runner: { micros: number };
      };
    };
    const read = async (query: string) => (await (await request(query)).json()) as Totals;

    const all = await read("");
    expect(all.billing).toBe("all");
    expect(all.total.agent).toMatchObject({ inputTokens: 1111, turns: 4 });
    expect(all.total.agent.costs).toEqual([
      {
        currency: "USD",
        micros: 1111,
        estimatedMicros: 0,
        paidMicros: 110,
        includedMicros: 1,
        unknownMicros: 1000,
      },
    ]);
    expect(await read("&billing=all")).toEqual(all);

    const paid = await read("&billing=paid");
    expect(paid.billing).toBe("paid");
    expect(paid.total.agent).toMatchObject({ inputTokens: 110, turns: 2 });
    expect(paid.total.agent.costs).toEqual([
      {
        currency: "USD",
        micros: 110,
        estimatedMicros: 0,
        paidMicros: 110,
        includedMicros: 0,
        unknownMicros: 0,
      },
    ]);
    expect(paid.total.runner).toEqual(all.total.runner);
    expect(paid.total.runner.micros).toBe(500);

    expect((await request("&billing=foo")).status).toBe(400);
    expect((await request("&billing=paid&billing=all")).status).toBe(400);

    await seed(
      db,
      (q) =>
        q.orm.insert(q.t.modelsDevPrice).values({
          agent: turn.agent,
          model: "fractional",
          inputMicros: 600_000,
          cachedReadMicros: 0,
          outputMicros: 0,
          fetchedAt: 0,
        }),
      (q) =>
        q.orm.insert(q.t.agentUsage).values(
          (["included", "pay_per_use"] as const).map((billing) => ({
            ...turn,
            id: billing,
            commandId: billing,
            model: "fractional",
            inputTokens: 1,
            billing,
          })),
        ),
    );
    expect((await read("&billing=all")).total.agent.costs).toEqual([
      {
        currency: "USD",
        micros: 1112,
        estimatedMicros: 1,
        paidMicros: 111,
        includedMicros: 1,
        unknownMicros: 1000,
      },
    ]);
    expect((await read("&billing=paid")).total.agent.costs).toEqual([
      {
        currency: "USD",
        micros: 111,
        estimatedMicros: 1,
        paidMicros: 111,
        includedMicros: 0,
        unknownMicros: 0,
      },
    ]);
  } finally {
    await fixture.close();
  }
});
