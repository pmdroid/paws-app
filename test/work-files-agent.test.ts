import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "../src/core";
import { insertQueuedItem, workStartForItemSteps, type Db } from "../src/db";
import {
  addWorkItemFile,
  listWorkItemFiles,
  WORK_FILE_MAX_BYTES,
  agentWorkFiles,
  createWorkFileInputLoader,
  memberMayAddWorkFiles,
  type MayAddWorkFiles,
  type WorkFileStorage,
} from "../src/work-files";
import { saveAndStartWork, startWorkFromIssue } from "../src/work-start";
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

test("a plugin brief gives the agent its issue files once and identifies missing inputs", async () => {
  const { db, storage } = await setup();
  const origin = "https://files.example.test";
  const foreign = "https://files.example.test.evil.test/no";
  const urls = ["bad.txt", "shot.gif", "huge.txt", "notes.txt", "archive.zip"].map(
    (name) => origin + "/" + name,
  );
  const description = `![screenshot](${urls[1]}?temporary=1) [notes](${urls[3]}) ${foreign} ${urls.join(" ")}`;
  const key = "DEMO-1";
  expect(
    await startWorkFromIssue(db, {
      instance: "demo-install",
      eventKey: "evt",
      issue: { provider: "demo", externalId: "1", key },
      owner: { workspaceId: "workspace", userId: "ada" },
      brief: { title: "Files", description, key },
    }),
  ).toEqual({ kind: "started" });
  const itemId = (await db.run((q) => workStartForItemSteps(q, "workspace", key)))!.itemId;
  const fetched: string[] = [];
  const files = {
    origin,
    async download({ url }: { url: string }) {
      fetched.push(url);
      const filename = url.split("/").at(-1)!;
      if (filename === "bad.txt") throw new Error("private provider error");
      const bytes =
        filename === "huge.txt"
          ? new Uint8Array(WORK_FILE_MAX_BYTES + 1)
          : Buffer.from(
              filename === "shot.gif"
                ? "GIF89a"
                : filename === "archive.zip"
                  ? "PK\x03\x04"
                  : "hello",
            );
      return { filename, bytes };
    },
  };
  const options = {
    store: db,
    storage,
    itemId,
    issueFiles: async (instance: string) => (instance === "demo-install" ? files : undefined),
  };
  const load = () =>
    createWorkFileInputLoader(options)({
      workspace: "/remote/work/tree",
      prompt: description + " " + origin + "/injected",
      signal: new AbortController().signal,
    });
  const loaded = await load();
  expect(loaded.inputFiles.map((i) => i.mimeType).sort()).toEqual(["image/gif", "text/plain"]);
  for (const input of loaded.inputFiles)
    expect(loaded.prompt).toContain(input.path.replace("/remote/work/tree/", "./"));
  expect(loaded.prompt).toContain(foreign);
  expect(loaded.prompt).not.toContain("temporary=1");
  expect(loaded.prompt).not.toContain("private provider error");
  for (const name of ["bad.txt", "huge.txt", "archive.zip"])
    expect(loaded.prompt).toContain("Missing file: " + name);
  expect(fetched.sort()).toEqual([...urls].sort());
  expect((await load()).inputFiles).toHaveLength(2);
  expect(await listWorkItemFiles(db, itemId, "input")).toHaveLength(2);
  expect(fetched.filter((u) => u === urls[1])).toHaveLength(1);
  expect(loaded.prompt.split("\n")[0]).toContain("![screenshot](./.paws-linear-inputs/files/");
  const attempts = fetched.length;
  await setMember(db, "ada", { active: 0 });
  expect((await load()).inputFiles).toHaveLength(0);
  expect(fetched).toHaveLength(attempts);
});

test("issue files share the work's input count limit with personal attachments", async () => {
  const { db, storage } = await setup();
  const origin = "https://files.example.test";
  const description = Array.from({ length: 10 }, (_, i) => origin + "/" + i + ".txt").join(" ");
  const result = await saveAndStartWork(db, {
    actor: { workspaceId: "workspace", userId: "ada" },
    source: { provider: "demo", externalId: "count", key: "DEMO-2" },
    sourceInstance: "files-demo",
    title: "Read these files",
    brief: description,
    mode: "code",
    idempotencyKey: "count",
  });
  if (!result.ok) throw new Error(result.refusal.message);
  const itemId = result.item.id;
  await file(db, storage, itemId, {
    filename: "notes.md",
    body: "memo",
    addedBy: "ada",
    now: 2000,
  });
  const load = createWorkFileInputLoader({
    store: db,
    storage,
    itemId,
    issueFiles: async () => ({
      origin,
      download: async ({ url }) => ({ filename: "input.txt", bytes: Buffer.from(url) }),
    }),
  });
  const resultFiles = await load({
    workspace: "/remote/work/tree",
    prompt: description,
    signal: new AbortController().signal,
  });
  expect(resultFiles.inputFiles).toHaveLength(10);
  expect(resultFiles.prompt).toContain("Missing file: 9.txt");
  expect(await listWorkItemFiles(db, itemId, "input")).toHaveLength(10);
});
