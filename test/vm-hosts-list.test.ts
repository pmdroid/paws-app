import { afterEach, expect, test } from "bun:test";
import {
  insertIssueVmSteps,
  recordRunnerHostStatusSteps,
  saveVmHostSteps,
  type Db,
} from "../src/db";
import { handleVmHostsListRequest, type WorkspaceVmHostsView } from "../src/vm-hosts";
import type { WorkspacePrincipal } from "../src/workspace";
import { withoutForeignKeys } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const GIB = 1024 ** 3;
const NOW = 1_000_000_000;
const LIVE = "01JRRNNER0000000000000000A";
const GONE = "01JRRNNER0000000000000000B";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function store(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await withoutForeignKeys(db);
  await db.transaction(function* (q) {
    for (const [id, name, active, revokedAt] of [
      ["grace", "Grace", 1, null],
      ["ada", "Ada", 1, null],
      ["linus", "Linus", 0, null],
      ["ken", "Ken", 1, 5],
    ] as const) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id, linearUserId: `linear-${id}`, name, email: `${id}@acme.test` }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "acme",
          userId: id,
          role: id === "grace" ? "admin" : "member",
          source: "linear",
          active,
          revokedAt,
          checkedAt: 0,
        }),
      );
    }
    for (const [id, name, lastSeenAt] of [
      [LIVE, "goldbox", NOW - 1_000],
      [GONE, "silverbox", NOW - 600_000],
    ] as const) {
      yield* q.exec(
        q.orm.insert(q.t.runner).values({
          id,
          workspaceId: "acme",
          ownerUserId: "grace",
          name,
          status: "active",
          createdAt: 0,
          lastSeenAt,
        }),
      );
      yield* recordRunnerHostStatusSteps(q, id, { cpuCount: 20, memoryTotalBytes: 121 * GIB }, 1);
      yield* saveVmHostSteps(q, { runnerId: id, updatedAt: 1, updatedBy: "grace" });
    }
    yield* insertIssueVmSteps(q, {
      workspaceId: "acme",
      itemId: "item-1",
      memberUserId: "ada",
      provider: "host",
      hostRunnerId: LIVE,
      now: 1,
    });
  });
  return db;
}

function call(db: Db, userId: string, method = "GET") {
  const principal = {
    workspaceId: "acme",
    userId,
    role: "member",
    authenticatedAt: 0,
    teamIds: [],
  } as WorkspacePrincipal;
  return handleVmHostsListRequest(new Request("http://127.0.0.1:8787/api/vm-hosts", { method }), {
    db,
    principal,
    now: () => NOW,
  }) as Promise<Response>;
}

test("a member sees every VM host with its VMs in use, offline ones too", async () => {
  const db = await store();
  const seen = (await (await call(db, "ada")).json()) as WorkspaceVmHostsView;
  expect(seen).toEqual({
    hosts: [
      {
        id: LIVE,
        name: "goldbox",
        status: "active",
        online: true,
        vmsInUse: 1,
        hasRoom: true,
        addedBy: "Grace",
      },
      {
        id: GONE,
        name: "silverbox",
        status: "active",
        online: false,
        vmsInUse: 0,
        hasRoom: true,
        addedBy: "Grace",
      },
    ],
  });
});

test("a host without space for the smallest VM has no room", async () => {
  const db = await store();
  await db.run((q) =>
    recordRunnerHostStatusSteps(q, LIVE, { cpuCount: 7, memoryTotalBytes: 121 * GIB }, 2),
  );
  const { hosts } = (await (await call(db, "ada")).json()) as WorkspaceVmHostsView;
  expect(hosts.map(({ name, hasRoom }) => [name, hasRoom])).toEqual([
    ["goldbox", false],
    ["silverbox", true],
  ]);
});

test("an inactive or removed member is refused, and only GET is allowed", async () => {
  const db = await store();
  expect((await call(db, "linus")).status).toBe(403);
  expect((await call(db, "ken")).status).toBe(403);
  expect((await call(db, "stranger")).status).toBe(403);
  expect((await call(db, "ada", "POST")).status).toBe(405);
});
