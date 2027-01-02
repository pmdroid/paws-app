import { afterEach, beforeEach, expect, test } from "bun:test";
import { standaloneTeamId, type Db, type IssueVm, type Q } from "../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
  itemIssueVmRepositorySteps,
} from "../src/issue-vm";
import { saveAndStartWorkSteps } from "../src/work-start";
import { workspaceDispatchPg } from "./fake-workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const NOW = Date.now();
const TEAM = standaloneTeamId("acme");
const actor = { workspaceId: "acme", userId: "ada" };

let db: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await tempStore());
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "acme", linearOrganizationId: null, name: "Acme", createdAt: NOW }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values({
        id: "ada",
        linearUserId: null,
        githubId: 1,
        name: "Ada",
        email: "ada@example.invalid",
      }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "acme",
        userId: "ada",
        role: "admin",
        source: "invite",
        active: 1,
        checkedAt: NOW,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUserTeam)
        .values({ workspaceId: "acme", userId: "ada", teamId: TEAM }),
  );
});
afterEach(() => close());

const connect = (name: string) =>
  seed(
    db,
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values({
        repository: `acme/${name}`,
        owner: "acme",
        repo: name,
        remoteUrl: `https://github.com/acme/${name}.git`,
        defaultBranch: "main",
        refreshedAt: NOW,
      }),
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: "acme", teamId: TEAM, repository: `acme/${name}` }),
  );

async function start(repository: string | null = null) {
  const started = await db.transaction((q) =>
    saveAndStartWorkSteps(q, {
      actor,
      idempotencyKey: `start-${repository}`,
      title: "Widgets",
      brief: "Sort the widgets.",
      repository,
    }),
  );
  if (!started.ok) throw new Error(started.refusal.message);
  return started.item.id;
}

function* placing(q: Q, itemId: string) {
  return yield* issueVmPlacementSteps(q, {
    workspaceId: "acme",
    memberUserId: "ada",
    itemId,
    providers: ["boat"],
    now: NOW,
    repository: yield* itemIssueVmRepositorySteps(q, {
      itemId,
      configured: [],
      source: ({ owner, repo }) => ({
        name: `${owner}/${repo}`,
        read: () => ({
          providers: ["boat"],
          resources: { cpus: 2, memory_gb: 4, disk_gb: 30 },
          packages: ["jq"],
        }),
      }),
    }),
  });
}
const tick = () => workspaceDispatchPg(db, { now: NOW, issueVm: placing });

const vms = () =>
  db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
    IssueVm[]
  >;

test("work that names a repository gets that repository's VM", async () => {
  await connect("web");
  const itemId = await start("acme/web");
  await tick();
  expect(await vms()).toEqual([
    expect.objectContaining({
      itemId,
      spec: { vcpus: 2, memoryGb: 4, diskGb: 30, packages: ["jq"], providers: ["boat"] },
    }),
  ]);
});

test("work without a repository still picks one before it gets a VM", async () => {
  await connect("web");
  const itemId = await start();
  const placement = await db.transaction((q) => placing(q, itemId));
  expect(placement).toEqual({ prepare: true });
  expect(await vms()).toEqual([]);
});

test("work that is placed again keeps the VM it asked for", async () => {
  await connect("web");
  const itemId = await start("acme/web");
  const driver = createFakeIssueVmDriver();
  const sweep = () => createIssueVmSweep(db, { drivers: { boat: driver }, now: () => NOW })();
  await tick();
  await tick();
  await sweep();
  await tick();
  await db.transaction((q) => placing(q, itemId));
  await sweep();
  expect(await vms()).toHaveLength(1);
  expect(driver.calls.filter(({ op }) => op === "create")).toHaveLength(1);
});
