import { eq } from "drizzle-orm";
import { expect, test } from "bun:test";
import { startDashboardFixture } from "./dashboard-fixture";
import { seed } from "./pglite-fixtures";

test("the issue VM route lists recent workspace VMs within the viewer's session scope", async () => {
  const fixture = await startDashboardFixture();
  try {
    const now = Date.now();
    const hour = 3_600_000;
    const spec = { vcpus: 2, memoryGb: 4, diskGb: 30, packages: [] };
    await seed(
      fixture.db,
      (q) =>
        q.orm.insert(q.t.runner).values(
          [
            { id: "host", name: "Build host" },
            { id: "runner", name: "Issue runner" },
          ].map((runner) => ({
            ...runner,
            workspaceId: "workspace",
            ownerUserId: "admin",
            status: "active" as const,
            createdAt: now,
          })),
        ),
      (q) =>
        q.orm.insert(q.t.issueVm).values(
          [
            {
              id: "awake",
              itemId: "PAS-1",
              memberUserId: "admin",
              state: "awake" as const,
              stateAt: now,
              createdAt: now - 3 * hour,
              hostRunnerId: "host",
              runnerId: "runner",
              spec,
            },
            {
              id: "creating",
              itemId: "PAS-2",
              memberUserId: "member",
              state: "creating" as const,
              stateAt: now,
              createdAt: now,
              operation: "create",
              generation: 1,
              providerProgress: {
                generation: 1,
                operation: "create" as const,
                stage: "booting",
                at: now,
              },
            },
            ...[
              { id: "deleted", state: "deleted" as const, stateAt: now },
              { id: "old-failure", state: "failed" as const, stateAt: now - 48 * hour },
              {
                id: "recent-failure",
                state: "failed" as const,
                stateAt: now - hour,
                failure: "No capacity",
              },
            ].map((vm) => ({
              ...vm,
              itemId: "PAS-1",
              memberUserId: "admin",
              createdAt: now - 49 * hour,
            })),
          ].map((vm) => ({ ...vm, workspaceId: "workspace", provider: "host" })),
        ),
    );
    const url = `${fixture.origin}/api/runners/issue-vms`;
    expect((await fetch(url)).status).toBe(401);

    type Listing = { vms: object[]; allowance: object };
    const read = async (cookie: string) => {
      const response = await fetch(url, { headers: { cookie } });
      expect(response.status).toBe(200);
      return (await response.json()) as Listing;
    };
    const list = async (cookie: string) => (await read(cookie)).vms;
    // Why: Deleted and failed VMs don't count, whoever is asking.
    const allowance = { inUse: 1, limit: 2, grantEndsAt: null };
    expect((await read(fixture.adminCookie)).allowance).toEqual(allowance);
    expect((await read(fixture.cookie)).allowance).toEqual(allowance);
    const admin = await list(fixture.adminCookie);
    expect(admin).toHaveLength(3);
    expect(admin).toMatchObject([
      {
        id: "creating",
        memberName: "Member",
        operation: "create",
        runnerName: null,
        phase: "booting",
      },
      {
        id: "awake",
        provider: "host",
        state: "awake",
        stateSince: now,
        createdAt: now - 3 * hour,
        operation: null,
        spec,
        failure: null,
        identifier: "PAS-1",
        title: "Fixture PAS-1",
        memberName: "Admin",
        hostRunnerName: "Build host",
        runnerName: "Issue runner",
      },
      { id: "recent-failure", failure: "No capacity" },
    ]);
    const own = (vms: object[]) => vms.map((vm) => (vm as { own: boolean }).own);
    expect(own(admin)).toEqual([false, true, true]);
    const seen = await list(fixture.cookie);
    expect(seen).toEqual([]);
    const personal = await fetch(url + "?own=1", { headers: { cookie: fixture.adminCookie } });
    const mine = (await personal.json()) as Listing;
    expect(own(mine.vms)).toEqual([true, true]);
    for (const key of ["spec", "runnerId", "runnerName", "hostRunnerName", "memberName", "failure"])
      expect(mine.vms[0]).not.toHaveProperty(key);
    expect(JSON.stringify(seen)).not.toContain("memberUserId");
    await seed(fixture.db, (q) =>
      q.orm
        .update(q.t.issueVm)
        .set({ provider: "orphan", providerVmId: "remote-1" })
        .where(eq(q.t.issueVm.id, "old-failure")),
    );
    const missing = (rows: unknown[]) =>
      rows.find((row) => (row as { id: string }).id === "old-failure");
    expect(missing(await list(fixture.adminCookie))).toMatchObject({
      installed: false,
      providerVmId: "remote-1",
    });
    const member = missing(await list(fixture.cookie));
    expect(member).toBeUndefined();
    await fixture.revoke();
    const personalRows = await list(fixture.cookie);
    expect(personalRows).toMatchObject([{ own: true, state: "creating", phase: "booting" }]);
    expect(Object.keys(personalRows[0]!).sort()).toEqual([
      "identifier",
      "own",
      "phase",
      "state",
      "stateSince",
      "title",
    ]);
  } finally {
    await fixture.close();
  }
});
