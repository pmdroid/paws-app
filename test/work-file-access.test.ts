import { afterEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ulid } from "../src/core";
import { insertQueuedItem, type Db } from "../src/db";
import {
  addWorkFilesAccess,
  addWorkItemFile,
  deleteWorkFileAccess,
  memberMayAddWorkFiles,
  seeWorkFiles,
  type WorkFileAsker,
  type WorkFileStorage,
} from "../src/work-files";
import { saveAndStartWork, saveWork } from "../src/work-start";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const asker = (userId: string, role: string): WorkFileAsker => ({
  workspaceId: "workspace",
  userId,
  role,
});
const ADA = asker("ada", "member");
const BEA = asker("bea", "member");
const OLA = asker("ola", "observer");
const ROOT = asker("root", "admin");
const EVE: WorkFileAsker = { workspaceId: "other", userId: "eve", role: "member" };

const member = (workspaceId: string, userId: string, role: string) => ({
  workspaceId,
  userId,
  role,
  source: "manual" as const,
  active: 1,
  checkedAt: 1,
});

async function setup(): Promise<{ db: Db; storage: WorkFileStorage }> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const root = await mkdtemp(join(tmpdir(), "paws-work-file-access-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.workspace).values([
        { id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 },
        { id: "other", linearOrganizationId: "org-2", name: "Other", createdAt: 1 },
      ]),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        ["ada", "bea", "ola", "root", "eve"].map((id) => ({
          id,
          linearUserId: `linear-${id}`,
          name: id,
          email: `${id}@example.test`,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member("workspace", "ada", "member"),
          member("workspace", "bea", "member"),
          member("workspace", "ola", "observer"),
          member("workspace", "root", "admin"),
          member("other", "eve", "member"),
        ]),
  );
  return { db, storage: { root, objects: () => null, secrets: async () => false } };
}

const work = (userId: string, key: string) => ({
  actor: { workspaceId: "workspace", userId },
  title: "Summarise the report",
  brief: "Read the attached report and write a summary.",
  mode: "artifact" as const,
  idempotencyKey: key,
  now: 1_000,
});

async function started(db: Db, userId = "ada"): Promise<string> {
  const result = await saveAndStartWork(db, work(userId, `start-${userId}`));
  if (!result.ok) throw new Error(result.refusal.message);
  return result.item.id;
}

const add = async (db: Db, who: WorkFileAsker, itemId: string) =>
  addWorkFilesAccess(who, await seeWorkFiles(db, who, itemId)).status;

async function file(
  db: Db,
  storage: WorkFileStorage,
  itemId: string,
  addedBy: string | null,
): Promise<string> {
  const result = await addWorkItemFile(db, storage, {
    itemId,
    direction: addedBy === null ? "output" : "input",
    source: addedBy === null ? "agent" : "person",
    filename: `${addedBy ?? "agent"}.txt`,
    bytes: new TextEncoder().encode(`from ${addedBy ?? "agent"}\n`),
    addedBy,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  return result.file.id;
}

describe("work with no source", () => {
  test("every member sees the files, and only the starter and admins add them", async () => {
    const { db } = await setup();
    const itemId = await started(db);
    expect(await seeWorkFiles(db, BEA, itemId)).not.toBeNull();
    expect(await seeWorkFiles(db, OLA, itemId)).not.toBeNull();
    expect(await add(db, ADA, itemId)).toBe("ok");
    expect(await add(db, ROOT, itemId)).toBe("ok");
    expect(await add(db, BEA, itemId)).toBe("forbidden");
    expect(await add(db, OLA, itemId)).toBe("forbidden");
  });

  test("a person who can't see the item is told nothing about it", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    const fileId = await file(db, storage, itemId, "ada");
    expect(await seeWorkFiles(db, EVE, itemId)).toBeNull();
    expect(await add(db, EVE, itemId)).toBe("hidden");
    expect((await deleteWorkFileAccess(db, EVE, fileId)).status).toBe("hidden");
    expect((await deleteWorkFileAccess(db, ADA, ulid(5))).status).toBe("hidden");
  });

  test("the uploader and admins delete a person's file; the owner deletes the agent's", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    const bea = await file(db, storage, itemId, "bea");
    const output = await file(db, storage, itemId, null);
    const status = async (who: WorkFileAsker, id: string) =>
      (await deleteWorkFileAccess(db, who, id)).status;
    expect(await status(BEA, bea)).toBe("ok");
    expect(await status(ROOT, bea)).toBe("ok");
    expect(await status(ADA, bea)).toBe("forbidden");
    expect(await status(ADA, output)).toBe("ok");
    expect(await status(BEA, output)).toBe("forbidden");
    expect(await status(ROOT, output)).toBe("ok");
    expect(await status(OLA, output)).toBe("forbidden");
  });

  test("on proposed work, the person who proposed it adds files and another member does not", async () => {
    const { db } = await setup();
    const saved = await saveWork(db, work("bea", "proposal"));
    if (!saved.ok) throw new Error(saved.refusal.message);
    expect(saved.item.state).toBe("proposed");
    expect(await add(db, BEA, saved.item.id)).toBe("ok");
    expect(await add(db, ADA, saved.item.id)).toBe("forbidden");
    expect(await add(db, ROOT, saved.item.id)).toBe("ok");
  });

  test("whether another person may still add files reads their member row now", async () => {
    const { db } = await setup();
    const itemId = await started(db);
    const ada = { workspaceId: "workspace", userId: "ada" };
    expect(await memberMayAddWorkFiles(db, ada, itemId)).toBe(true);
    expect(
      await memberMayAddWorkFiles(db, { workspaceId: "workspace", userId: "bea" }, itemId),
    ).toBe(false);
    expect(
      await memberMayAddWorkFiles(db, { workspaceId: "workspace", userId: "nobody" }, itemId),
    ).toBe(false);
    await seed(db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ active: 0 })
        .where(eq(q.t.workspaceMember.userId, "ada")),
    );
    expect(await memberMayAddWorkFiles(db, ada, itemId)).toBe(false);
  });
});

describe("work from Linear", () => {
  async function linearItem(db: Db): Promise<string> {
    const id = ulid(7);
    await insertQueuedItem(db, { id, title: "Sort widgets" });
    await seed(db, (q) =>
      q.orm.update(q.t.workItem).set({ sessionKey: "session-1" }).where(eq(q.t.workItem.id, id)),
    );
    return id;
  }

  test("adding follows the prompt rule of the Linear session", async () => {
    const { db } = await setup();
    const itemId = await linearItem(db);
    const addOnLinear = async (who: WorkFileAsker, sessionIds: string[]) =>
      addWorkFilesAccess(who, await seeWorkFiles(db, who, itemId, sessionIds)).status;
    expect(await addOnLinear(BEA, ["session-1"])).toBe("ok");
    expect(await addOnLinear(BEA, [])).toBe("hidden");
    expect(await addOnLinear(OLA, ["session-1"])).toBe("forbidden");
    await seed(db, (q) =>
      q.orm
        .update(q.t.workspaceMember)
        .set({ revokedAt: 5 })
        .where(eq(q.t.workspaceMember.userId, "bea")),
    );
    expect(await addOnLinear(BEA, ["session-1"])).toBe("hidden");
  });
});
