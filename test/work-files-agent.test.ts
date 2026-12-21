import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "../src/core";
import { insertQueuedItem, type Db } from "../src/db";
import {
  addWorkItemFile,
  agentWorkFiles,
  createWorkFileInputLoader,
  memberMayAddWorkFiles,
  type MayAddWorkFiles,
  type WorkFileStorage,
} from "../src/work-files";
import { saveAndStartWork } from "../src/work-start";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const member = (userId: string, role: string) => ({
  workspaceId: "workspace",
  userId,
  role,
  source: "manual" as const,
  active: 1,
  checkedAt: 1,
});

async function setup(): Promise<{ db: Db; storage: WorkFileStorage }> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const root = await mkdtemp(join(tmpdir(), "paws-work-files-agent-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        ["ada", "bea", "root"].map((id) => ({
          id,
          linearUserId: `linear-${id}`,
          name: id,
          email: `${id}@example.test`,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([member("ada", "member"), member("bea", "member"), member("root", "admin")]),
  );
  return { db, storage: { root, objects: () => null, secrets: async () => false } };
}

async function started(db: Db): Promise<string> {
  const result = await saveAndStartWork(db, {
    actor: { workspaceId: "workspace", userId: "ada" },
    title: "Summarise the report",
    brief: "Read the attached report and write a summary.",
    mode: "artifact",
    idempotencyKey: "start-ada",
    now: 1_000,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  return result.item.id;
}

async function file(
  db: Db,
  storage: WorkFileStorage,
  itemId: string,
  input: {
    filename: string;
    body: string;
    addedBy?: string | null;
    source?: "person" | "agent" | "source";
    direction?: "input" | "output";
    now: number;
  },
): Promise<string> {
  const result = await addWorkItemFile(db, storage, {
    itemId,
    direction: input.direction ?? "input",
    source: input.source ?? "person",
    filename: input.filename,
    bytes: new TextEncoder().encode(input.body),
    addedBy: input.addedBy ?? null,
    now: input.now,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  return result.file.id;
}

const names = async (db: Db, itemId: string) =>
  (await agentWorkFiles(db, itemId)).map((row) => row.filename);

const setMember = (db: Db, userId: string, values: { active?: number; revokedAt?: number }) =>
  seed(db, (q) =>
    q.orm.update(q.t.workspaceMember).set(values).where(eq(q.t.workspaceMember.userId, userId)),
  );

describe("the files the agent receives", () => {
  test("the starter's files come oldest first, with their type, size and checksum", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    await file(db, storage, itemId, {
      filename: "notes.md",
      body: "# Later\n",
      addedBy: "ada",
      now: 3_000,
    });
    await file(db, storage, itemId, {
      filename: "data.csv",
      body: "a,b\n1,2\n",
      addedBy: "ada",
      now: 2_000,
    });
    const files = await agentWorkFiles(db, itemId);
    expect(files.map((row) => [row.filename, row.mediaType, row.sizeBytes])).toEqual([
      ["data.csv", "text/csv", 8],
      ["notes.md", "text/markdown", 8],
    ]);
    expect(files.every((row) => /^[0-9a-f]{64}$/.test(row.sha256))).toBe(true);
  });

  test("files the agent produced and files a source copied are never fed back", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    await file(db, storage, itemId, {
      filename: "brief.md",
      body: "brief\n",
      addedBy: "ada",
      now: 2_000,
    });
    await file(db, storage, itemId, {
      filename: "result.md",
      body: "out\n",
      source: "agent",
      direction: "output",
      now: 2_100,
    });
    await file(db, storage, itemId, {
      filename: "loop.md",
      body: "loop\n",
      source: "agent",
      now: 2_200,
    });
    await file(db, storage, itemId, {
      filename: "copied.md",
      body: "copy\n",
      source: "source",
      addedBy: "ada",
      now: 2_300,
    });
    await file(db, storage, itemId, { filename: "nobody.md", body: "who\n", now: 2_400 });
    expect(await names(db, itemId)).toEqual(["brief.md"]);
  });

  test("a file stops reaching the agent once its person may no longer add files", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    await file(db, storage, itemId, {
      filename: "ada.md",
      body: "ada\n",
      addedBy: "ada",
      now: 2_000,
    });
    await file(db, storage, itemId, {
      filename: "bea.md",
      body: "bea\n",
      addedBy: "bea",
      now: 2_100,
    });
    await file(db, storage, itemId, {
      filename: "gone.md",
      body: "gone\n",
      addedBy: "gone",
      now: 2_200,
    });
    expect(await names(db, itemId)).toEqual(["ada.md"]);
    await setMember(db, "ada", { active: 0 });
    expect(await names(db, itemId)).toEqual([]);
  });

  test("an admin's file reaches the agent while the admin is active", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    await file(db, storage, itemId, {
      filename: "admin.md",
      body: "admin\n",
      addedBy: "root",
      now: 2_000,
    });
    expect(await names(db, itemId)).toEqual(["admin.md"]);
    await setMember(db, "root", { revokedAt: 5 });
    expect(await names(db, itemId)).toEqual([]);
  });

  test("work with no files gives an empty list", async () => {
    const { db } = await setup();
    expect(await agentWorkFiles(db, await started(db))).toEqual([]);
  });

  test("each distinct person is checked once", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    const people: [string, string][] = [
      ["ada", "a1.md"],
      ["root", "r1.md"],
      ["ada", "a2.md"],
      ["bea", "b1.md"],
      ["root", "r2.md"],
      ["ada", "a3.md"],
    ];
    for (const [index, [addedBy, filename]] of people.entries())
      await file(db, storage, itemId, {
        filename,
        body: `${filename}\n`,
        addedBy,
        now: 2_000 + index,
      });
    const checked: string[] = [];
    const mayAdd: MayAddWorkFiles = async (store, who, id) => {
      checked.push(who.userId);
      return memberMayAddWorkFiles(store, who, id);
    };
    const files = await agentWorkFiles(db, itemId, { mayAdd });
    expect(checked).toEqual(["ada", "root", "bea"]);
    expect(files.map((row) => row.filename)).toEqual(["a1.md", "r1.md", "a2.md", "r2.md", "a3.md"]);
  });

  test("the input loader hands the agent only the files that are let through", async () => {
    const { db, storage } = await setup();
    const itemId = await started(db);
    await file(db, storage, itemId, {
      filename: "ada.md",
      body: "ada\n",
      addedBy: "ada",
      now: 2_000,
    });
    await file(db, storage, itemId, {
      filename: "bea.md",
      body: "bea\n",
      addedBy: "bea",
      now: 2_100,
    });
    const loaded = await createWorkFileInputLoader({ store: db, storage, itemId })({
      workspace: "/remote/work/tree",
      prompt: "Do the work.",
      signal: new AbortController().signal,
    });
    expect(loaded.inputFiles.map((input) => input.path)).toEqual([
      "/remote/work/tree/.paws-linear-inputs/files/ada.md",
    ]);
    expect(loaded.prompt).not.toContain("bea.md");
  });

  test("a Linear item gives no work item files, so its Linear inputs stay as they are", async () => {
    const { db, storage } = await setup();
    const itemId = ulid(7);
    await insertQueuedItem(db, { id: itemId, title: "Sort widgets" });
    await file(db, storage, itemId, {
      filename: "ada.md",
      body: "ada\n",
      addedBy: "ada",
      now: 2_000,
    });
    let calls = 0;
    const files = await agentWorkFiles(db, itemId, {
      mayAdd: async () => {
        calls += 1;
        return true;
      },
    });
    expect(files).toEqual([]);
    expect(calls).toBe(0);
  });
});
