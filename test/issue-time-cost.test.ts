import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { beginImplementRun, insertQueuedItem } from "../src/db";
import { parseIssueDetailResponse } from "../src/dashboard/src/contract";
import { createLiveStatusProvider } from "../src/dashboard/src/live/provider";
import { startDashboardFixture, type DashboardFixture } from "./dashboard-fixture";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const HOUR = 3_600_000;

let f: DashboardFixture;
beforeAll(async () => {
  f = await startDashboardFixture();
  const start = Date.UTC(2026, 11, 1, 10);
  const usage = (id: string, itemId: string, workspaceId: string, micros: number) => ({
    id,
    commandId: `command-${id}`,
    itemId,
    workspaceId,
    agent: "claude",
    generation: 1,
    costMicros: BigInt(micros),
    currency: "USD",
    reported: true,
    observedAt: start + HOUR,
  });
  const vm = (id: string, itemId: string, workspaceId: string) => ({
    id,
    itemId,
    workspaceId,
    memberUserId: "member",
    provider: "boat",
    state: "asleep" as const,
    createdAt: start,
    stateAt: start + HOUR,
  });
  await seed(
    f.db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace-b", linearOrganizationId: "org-b", name: "B", createdAt: 0 }),
    (q) =>
      q.orm
        .insert(q.t.agentUsage)
        .values([
          usage("mine", "PAS-1", "workspace", 1_500_000),
          usage("theirs", "PAS-2", "workspace-b", 7_000_000),
        ]),
    (q) =>
      q.orm
        .insert(q.t.issueVm)
        .values([vm("vm-mine", "PAS-1", "workspace"), vm("vm-theirs", "PAS-2", "workspace-b")]),
    (q) =>
      q.orm.insert(q.t.issueVmAwake).values([
        {
          id: "awake-mine",
          issueVmId: "vm-mine",
          startedAt: start,
          endedAt: start + HOUR,
          hourlyUsd: 1,
        },
        {
          id: "awake-theirs",
          issueVmId: "vm-theirs",
          startedAt: start,
          endedAt: start + 2 * HOUR,
          hourlyUsd: 5,
        },
      ]),
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegationId: "epic-PAS-1" })
        .where(eq(q.t.workItem.id, "PAS-3")),
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ delegationId: "epic-PAS-1" })
        .where(eq(q.t.workItem.id, "PAS-4")),
  );
});
afterAll(async () => {
  await f.close();
});

const get = (path: string) => fetch(`${f.origin}${path}`, { headers: { cookie: f.cookie } });

test("members get no cross-attempt meter, admins get the visible sessions only", async () => {
  const response = await fetch(f.origin + "/api/issues/PAS-1", {
    headers: { cookie: f.adminCookie },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { timeCost?: unknown };
  const parsed = parseIssueDetailResponse(body);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.response.timeCost?.issue.agent.turns).toBe(1);
  const restricted = await createLiveStatusProvider(f.db, { sessionIds: ["session-mine"] }).issue(
    "PAS-1",
  );
  const model = restricted!.timeCost!;
  expect(model.issue.agent).toMatchObject({
    records: 1,
    turns: 1,
    amounts: [{ currency: "USD", micros: 1_500_000, estimatedMicros: 0 }],
    status: "reported",
  });
  expect(model.issue.vm).toMatchObject({ vms: 1, runtimeMs: HOUR });
  expect(model.issue.vm.amounts[0]?.micros).toBe(1_000_000);
  expect(model.items.map((item) => [item.workItemId, item.role])).toEqual([
    ["PAS-1", "issue"],
    ["PAS-3", "sibling"],
  ]);
  expect(model.group?.agent.records).toBe(1);
  const text = JSON.stringify(model);
  for (const hidden of ["PAS-2", "PAS-4", "vm-theirs", "7000000"])
    expect(text).not.toContain(hidden);
  const personal = await get("/api/issues/PAS-1");
  expect(personal.status).toBe(200);
  expect(await personal.json()).not.toHaveProperty("timeCost");
});

test("another team's or workspace's issue stays unknown", async () => {
  expect((await get("/api/issues/PAS-2")).status).toBe(404);
});

test("an item with no external issue reference gets its figures under its own id", async () => {
  const { db, close } = await tempStore();
  try {
    const at = Date.now() - HOUR;
    await insertQueuedItem(db, {
      id: "work-1",
      title: "Standalone work",
      sessionKey: "s",
      now: at,
    });
    await seed(db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ linearIdentifier: "", linearIssueId: "" })
        .where(eq(q.t.workItem.id, "work-1")),
    );
    await beginImplementRun(db, "work-1", at + 60_000);
    const provider = createLiveStatusProvider(db);
    const detail = await provider.issue("work-1");
    expect(detail?.timeCost?.items).toMatchObject([
      { workItemId: "work-1", key: "work-1", role: "issue" },
    ]);
    expect(detail?.timeCost?.issue.elapsed?.open).toBe(true);
    expect(detail?.timeCost?.issue.elapsed?.ms).toBeGreaterThanOrEqual(HOUR);
    expect(detail?.timeCost?.issue.agent.status).toBe("none");
    expect(detail?.timeCost?.items[0]?.intervals.map((entry) => entry.state)).toEqual([
      "queued",
      "running",
    ]);
  } finally {
    await close();
  }
});
