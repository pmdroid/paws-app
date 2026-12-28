import { afterEach, expect, test } from "bun:test";
import { count } from "drizzle-orm";
import { postgresDb, type Db } from "../src/db";
import { startServer } from "../src/server";
import {
  createWorkspaceAccess,
  startWorkspaceAccess,
  type WorkspaceAccess,
} from "../src/workspace";
import { pgliteDb } from "./pglite";

const cleanups: (() => void | Promise<void>)[] = [];
const origin = "https://paws.example";

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const pg = await pgliteDb();
  cleanups.push(async () => {
    await pg.$client.close();
  });
  return { db: postgresDb(pg), another: postgresDb(pg) };
}

async function requests(db: Db) {
  return await db.run((q) =>
    q.one(q.orm.select({ count: count() }).from(q.t.workspaceOauthRequest)),
  );
}

function options(db: Db) {
  return {
    store: db,
    publicUrl: origin,
    clientId: "",
    installedOrganization: null,
    githubAttributionClient: { clientId: "fixture-client", clientSecret: "fixture-secret" },
    log() {},
  };
}

test("production access keeps one visitor's failed callbacks separate from another's", async () => {
  const { db } = await fixture();
  const runtime = startWorkspaceAccess(options(db));
  cleanups.push(() => runtime.stop());
  const access: WorkspaceAccess = await runtime.access;
  const request = () => new Request(`${origin}/auth/github/callback`);
  for (let attempt = 0; attempt < 5; attempt++)
    expect((await access.handle(request(), { ip: "192.0.2.1" }))?.status).toBe(400);
  expect((await access.handle(request(), { ip: "192.0.2.1" }))?.status).toBe(429);
  expect((await access.handle(request(), { ip: "192.0.2.2" }))?.status).toBe(400);
});

test("GitHub sign-in starts have a per-client limit before saving state", async () => {
  const { db } = await fixture();
  let now = 1_000;
  const access = createWorkspaceAccess({ ...options(db), now: () => now, log() {} });
  cleanups.push(() => access.stop());
  const start = (ip: string) => access.handle(new Request(`${origin}/auth/github`), { ip });
  for (let attempt = 0; attempt < 10; attempt++)
    expect((await start("192.0.2.1"))?.status).toBe(303);
  const blocked = await start("192.0.2.1");
  expect(blocked?.status).toBe(429);
  expect(blocked?.headers.get("retry-after")).toBe("60");
  expect(await requests(db)).toEqual({
    count: 10,
  });
  expect((await start("192.0.2.2"))?.status).toBe(303);
  now += 60_000;
  expect((await start("192.0.2.1"))?.status).toBe(303);
});

test("OAuth state stays bounded across instances and admits starts after expiration", async () => {
  const { db, another } = await fixture();
  let now = 1000;
  const first = createWorkspaceAccess({ ...options(db), now: () => now });
  const second = createWorkspaceAccess({ ...options(another), now: () => now });
  const start = (access: WorkspaceAccess, ip: string) =>
    access.handle(new Request(origin + "/auth/github"), { ip });
  await db.run((q) =>
    q.exec(
      q.orm.insert(q.t.workspaceOauthRequest).values(
        Array.from({ length: 999 }, (_, n) => ({
          stateHash: String(n),
          browserHash: "fixture",
          verifier: "",
          expiresAt: now + 600_000,
          provider: "github",
        })),
      ),
    ),
  );
  expect((await start(first, "first"))?.status).toBe(303);
  expect((await start(second, "other"))?.status).toBe(429);
  expect(await requests(db)).toEqual({
    count: 1_000,
  });
  now += 600_000;
  expect((await start(second, "other"))?.status).toBe(303);
  expect(await requests(db)).toEqual({
    count: 1,
  });
});

test("sign-in uses the socket peer rather than forwarded headers for rate limits", async () => {
  const { db } = await fixture();
  const ready = Promise.withResolvers<WorkspaceAccess>();
  const server = startServer({
    db,
    hostname: "127.0.0.1",
    port: 0,
    workspaceAccess: ready.promise,
  });
  cleanups.push(() => server.stop(true));
  const publicUrl = "http://127.0.0.1:" + server.port;
  ready.resolve(createWorkspaceAccess({ ...options(db), publicUrl }));
  const start = (ip: string) =>
    fetch(publicUrl + "/auth/github", {
      redirect: "manual",
      headers: { "x-forwarded-for": ip, "x-real-ip": ip },
    });
  for (let i = 1; i <= 10; i++) expect((await start("192.0.2." + i)).status).toBe(303);
  expect((await start("192.0.2.11")).status).toBe(429);
});
