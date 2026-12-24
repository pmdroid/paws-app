import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseSetupResponse, SETUP_API_PATH } from "../src/dashboard";
import {
  createAgentAccount,
  insertIssueVmGrantSteps,
  saveVmHostSteps,
  viewerSetupFactsSteps,
  type IssueVmProvider,
} from "../src/db";
import { startDashboardFixture, type DashboardFixture } from "./dashboard-fixture";
import { seed, seedCredential } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { seedSettings } from "./saved-settings";

let f: DashboardFixture;
let providers: IssueVmProvider[] = ["host"];
beforeAll(async () => {
  f = await startDashboardFixture({ issueVmProviders: () => providers });
});
afterAll(async () => {
  await f.close();
});

const get = (cookie?: string) =>
  fetch(`${f.origin}${SETUP_API_PATH}`, { headers: cookie ? { cookie } : {} });

async function readSetup(cookie: string) {
  const response = await get(cookie);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const parsed = parseSetupResponse(await response.json());
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

test("setup facts require a signed-in viewer", async () => {
  const response = await get();
  expect(response.status).toBe(401);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("setup facts use configured providers and the viewer's VM allowance", async () => {
  expect(await readSetup(f.adminCookie)).toMatchObject({
    role: "admin",
    helperKey: false,
    github: false,
    issueVms: false,
  });

  await seed(f.db, (q) =>
    q.orm.insert(q.t.runner).values({
      id: "host",
      workspaceId: "workspace",
      ownerUserId: "admin",
      name: "host",
      status: "active",
      createdAt: 0,
    }),
  );
  expect((await readSetup(f.adminCookie)).issueVms).toBe(false);
  await f.db.run((q) =>
    saveVmHostSteps(q, {
      runnerId: "host",
      vmVcpus: 2,
      vmMemoryGb: 4,
      vmDiskGb: 30,
      reserveVcpus: 4,
      reserveMemoryGb: 8,
      slotCap: null,
      updatedAt: 1,
      updatedBy: "admin",
    }),
  );
  expect(await readSetup(f.adminCookie)).toMatchObject({
    issueVms: true,
    issueVmAllowance: true,
  });
  expect((await readSetup(f.cookie)).issueVms).toBe(true);

  await seedSettings(f.db, "[issue_vm]\nper_member = 0\n");
  expect(await readSetup(f.cookie)).not.toHaveProperty("helperKey");
  expect(await readSetup(f.cookie)).toMatchObject({
    role: "member",
    issueVms: false,
    issueVmAllowance: false,
  });
  const now = Date.now();
  await f.db.run((q) =>
    insertIssueVmGrantSteps(q, {
      workspaceId: "workspace",
      memberUserId: "member",
      limit: 1,
      endsAt: now + 60_000,
      grantedBy: "admin",
      now,
    }),
  );
  expect(await readSetup(f.cookie)).toMatchObject({ issueVms: true, issueVmAllowance: true });

  providers = ["boat"];
  expect((await readSetup(f.cookie)).issueVms).toBe(true);
});

test("setup facts scope credentials and delegation to the viewer", async () => {
  const account = await createAgentAccount(f.db, {
    workspaceId: "workspace",
    ownerUserId: "member",
    agent: "codex",
    label: "Codex",
    now: 1,
  });
  expect(await readSetup(f.cookie)).toMatchObject({ agent: false });
  await seedCredential(f.db, account.id, "codex");
  expect(await readSetup(f.cookie)).toMatchObject({ agent: true });
  expect((await readSetup(f.adminCookie)).agent).toBe(false);

  await seed(f.db, (q) => q.orm.update(q.t.workItem).set({ ownerUserId: "admin" }));
  expect((await readSetup(f.adminCookie)).delegated).toBe(true);
  expect((await readSetup(f.cookie)).delegated).toBe(false);
  await seed(f.db, (q) => q.orm.update(q.t.workItem).set({ ownerUserId: "member" }));
  expect((await readSetup(f.cookie)).delegated).toBe(true);
});

test("setup facts say whether the workspace is connected to Linear", async () => {
  expect((await readSetup(f.adminCookie)).linear).toBe(true);
  const workspaceId = await f.db.run(function* (q) {
    const row = yield* q.one(q.orm.select({ id: q.t.workspace.id }).from(q.t.workspace));
    return row!.id;
  });
  const { db, close } = await tempStore();
  try {
    await seed(db, (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: workspaceId, linearOrganizationId: null, name: "Paws", createdAt: 1 }),
    );
    const facts = await db.run((q) => viewerSetupFactsSteps(q, workspaceId, "admin", true));
    expect(facts.linear).toBe(false);
    expect(facts.workspace).toBe("Paws");
  } finally {
    await close();
  }
});
