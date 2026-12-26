import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { MEMBERSHIP_BACKSTOP_MS, workspaceMember, type Db } from "../src/db";
import { adminLinkMain } from "../src/index";
import { LinearEntityNotFoundError } from "../src/linear";
import type { IssueSourceMember } from "../src/plugins";
import { createAdminLink, createWorkspaceAccess, WORKSPACE_COOKIE } from "../src/workspace";
import { migratedHome, withHomeStore } from "./helpers";
import { tempStore } from "./pglite";

const ORIGIN = "https://paws.example";
const NOW = 1_800_000_000_000;
const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function people(db: Db, organizationId: string | null = "org") {
  await db.run(function* (q) {
    const { workspace, workspaceUser, workspaceMember: member } = q.t;
    yield* q.exec(
      q.orm
        .insert(workspace)
        .values({ id: "ws", linearOrganizationId: organizationId, name: "Org", createdAt: 1 }),
    );
    for (const [id, role, githubId] of [
      ["ada", "admin", 1],
      ["bob", "admin", 2],
      ["cy", "member", 3],
    ] as const) {
      const linearUserId = organizationId === null ? null : `linear-${id}`;
      yield* q.exec(
        q.orm
          .insert(workspaceUser)
          .values({ id, linearUserId, githubId, name: id, email: `${id}@example.com` }),
      );
      yield* q.exec(
        q.orm.insert(member).values({
          workspaceId: "ws",
          userId: id,
          role,
          source: "manual",
          active: 1,
          checkedAt: 1,
        }),
      );
    }
  });
}

async function fixture(member: () => Promise<Partial<IssueSourceMember>>) {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await people(db);
  let time = NOW;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: ORIGIN,
    clientId: "client",
    installedOrganization: { id: "org", name: "Org" },
    memberships: {
      installation: async () => ({ id: "org", name: "Org" }),
      member: async (organizationId, userId) => ({
        organizationId,
        userId,
        active: true,
        guest: false,
        admin: false,
        teamIds: ["team"],
        ...(await member()),
      }),
    },
    now: () => time,
  });
  const link = async (person: string | null = "ada@example.com") => {
    const made = await createAdminLink(db, { publicUrl: ORIGIN, person, now: time });
    if ("error" in made) throw new Error(made.error);
    return made.link;
  };
  const open = async (url: string, cookie = "") => {
    const response = await access.handle(new Request(url, { headers: { cookie } }));
    const session = response?.headers
      .getSetCookie()
      .find((value) => value.startsWith(`${WORKSPACE_COOKIE}=`));
    return { status: response?.status, cookie: session?.split(";")[0] ?? "" };
  };
  const session = async (cookie: string) =>
    (await open(`${ORIGIN}/api/auth/session`, cookie)).status;
  return { db, link, open, session, wait: (ms: number) => (time += ms) };
}

const unavailable = async (): Promise<never> => {
  throw new Error("Linear is unavailable");
};

test("an admin link signs in once while Linear can't answer, until the next membership check", async () => {
  const f = await fixture(unavailable);
  const link = await f.link();
  const opened = await f.open(link);
  expect(opened.status).toBe(303);
  expect(await f.session(opened.cookie)).toBe(200);
  expect((await f.open(link)).status).toBe(403);
  f.wait(MEMBERSHIP_BACKSTOP_MS);
  expect(await f.session(opened.cookie)).toBe(503);
  expect((await f.open(await f.link(), opened.cookie)).status).toBe(303);
});

test("Linear is asked first: a person removed there, or a guest, stays out", async () => {
  for (const member of [{ active: false }, { guest: true }]) {
    const f = await fixture(async () => member);
    expect((await f.open(await f.link())).status).toBe(403);
    expect((await workspaceMember(f.db, "ws", "ada"))?.active).toBe(false);
  }
});

test("a person Linear no longer knows stays out", async () => {
  const f = await fixture(async () => {
    throw new LinearEntityNotFoundError("Entity not found: User");
  });
  expect((await f.open(await f.link())).status).toBe(403);
});

test("an expired, replaced or made-up link, and one of a person who is no longer an admin, open nothing", async () => {
  const f = await fixture(unavailable);
  const replaced = await f.link();
  const expired = await f.link();
  expect((await f.open(replaced)).status).toBe(403);
  f.wait(15 * 60_000);
  expect((await f.open(expired)).status).toBe(403);
  expect((await f.open(`${ORIGIN}/auth/admin?token=${"a".repeat(43)}`)).status).toBe(403);
  expect((await f.open(`${ORIGIN}/auth/admin`)).status).toBe(403);
  for (const change of [{ role: "member" }, { role: "admin", revokedAt: 1 }]) {
    const link = await f.link("bob@example.com");
    await f.db.run((q) =>
      q.exec(
        q.orm.update(q.t.workspaceMember).set(change).where(eq(q.t.workspaceMember.userId, "bob")),
      ),
    );
    const opened = await f.open(link);
    expect(opened).toEqual({ status: 403, cookie: "" });
    await f.db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workspaceMember)
          .set({ role: "admin" })
          .where(eq(q.t.workspaceMember.userId, "bob")),
      ),
    );
  }
});

test("only an admin who can sign in gets a link, and several admins are listed", async () => {
  const f = await fixture(unavailable);
  await expect(f.link(null)).rejects.toThrow(
    "Choose an admin: paws admin-link <email>\n  ada@example.com  ada\n  bob@example.com  bob",
  );
  await expect(f.link("cy@example.com")).rejects.toThrow("No admin has the email cy@example.com");
});

test("paws admin-link prints the link, and says to stop a running Paws on its built-in database", async () => {
  const home = await migratedHome();
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await withHomeStore(home, (db) => people(db, null));
  const errors = spyOn(console, "error").mockImplementation(() => undefined);
  cleanups.push(() => errors.mockRestore());
  const printed: string[] = [];
  const run = (...argv: string[]) =>
    adminLinkMain(argv, { PAWS_HOME: home, PAWS_PUBLIC_URL: ORIGIN }, (text) => printed.push(text));
  expect(await run("ada@example.com")).toBe(0);
  expect(await withHomeStore(home, () => run("ada@example.com"))).toBe(1);
  expect(errors.mock.calls.at(-1)?.[0]).toContain("Stop Paws, run this again");
  expect(await run("--help")).toBe(1);
  expect(errors.mock.calls.at(-1)?.[0]).toBe("usage: paws admin-link [email]");
  const missing = join(home, "missing");
  expect(await adminLinkMain([], { PAWS_HOME: missing, PAWS_PUBLIC_URL: ORIGIN })).toBe(1);
  expect(errors.mock.calls.at(-1)?.[0]).toContain("There is no Paws database at");
  expect(existsSync(missing)).toBe(false);
  expect(printed).toHaveLength(1);
  await withHomeStore(home, async (store) => {
    const access = createWorkspaceAccess({
      store,
      publicUrl: ORIGIN,
      clientId: "",
      installedOrganization: null,
    });
    expect((await access.handle(new Request(printed[0]!)))?.status).toBe(303);
  });
});
