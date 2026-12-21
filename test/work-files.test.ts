import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { applyWorkItemEvent, type Db } from "../src/db";
import { createFakeRunFileObjects } from "../src/run-files";
import { handleWorkFilesRequest, workFormFiles, type WorkFileStorage } from "../src/work-files";
import {
  addWorkItemFile,
  checkWorkFile,
  createFakeWorkItemFileRemoval,
  createWorkFileArtifactPublisher,
  createWorkFileInputLoader,
  listWorkItemFiles,
  readWorkItemFile,
  removeWorkItemFiles,
  WORK_FILE_INPUT_DIRECTORY,
  WORK_FILE_MAX_BYTES,
  workFileName,
} from "../src/work-files";
import { handleWorkRequest, WORK_API_PATH } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { rows, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const principal = (userId: string, role: string): WorkspacePrincipal => ({
  workspaceId: "workspace",
  userId,
  role: role as WorkspacePrincipal["role"],
  authenticatedAt: 1,
  teamIds: [],
});
const ADA = principal("ada", "member");
const BEA = principal("bea", "member");
const OLA = principal("ola", "observer");
const ROOT = principal("root", "admin");

const text = (value: string) => new TextEncoder().encode(value);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "paws-work-files-"));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function setup(): Promise<{ db: Db; storage: WorkFileStorage }> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const member = (userId: string, role: string) => ({
    workspaceId: "workspace",
    userId,
    role,
    source: "manual" as const,
    active: 1,
    checkedAt: 1,
  });
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm.insert(q.t.workspaceUser).values(
        ["ada", "bea", "ola", "root"].map((id) => ({
          id,
          linearUserId: `linear-${id}`,
          name: id[0]!.toUpperCase() + id.slice(1),
          email: `${id}@example.test`,
        })),
      ),
    (q) =>
      q.orm
        .insert(q.t.workspaceMember)
        .values([
          member("ada", "member"),
          member("bea", "member"),
          member("ola", "observer"),
          member("root", "admin"),
        ]),
  );
  return { db, storage: { root: await directory(), objects: () => null } };
}

const work = (token: string) => ({
  clientToken: token,
  title: "Summarise the report",
  brief: "Read the attached report and write a summary.",
  acceptanceCriteria: "",
  repository: "",
  mode: "artifact",
});

function workForm(token: string, files: { name: string; bytes: Uint8Array }[]): Request {
  const form = new FormData();
  form.set("work", JSON.stringify(work(token)));
  for (const file of files) form.append("file", new File([file.bytes], file.name), file.name);
  return new Request(`http://paws.test${WORK_API_PATH}`, { method: "POST", body: form });
}

/** Starts native work as Ada through the New work form, with these files. */
async function start(
  db: Db,
  storage: WorkFileStorage,
  files: { name: string; bytes: Uint8Array }[] = [],
): Promise<string> {
  const response = await handleWorkRequest(workForm(`token-${files.length}`, files), {
    store: db,
    principal: ADA,
    files: workFormFiles(db, storage),
  });
  expect(response!.status).toBe(201);
  return ((await response!.json()) as { itemId: string }).itemId;
}

const filesUrl = (itemId: string) => `http://paws.test/api/work/files?item=${itemId}`;

function upload(itemId: string, files: { name: string; bytes: Uint8Array }[]): Request {
  const form = new FormData();
  for (const file of files) form.append("file", new File([file.bytes], file.name), file.name);
  return new Request(filesUrl(itemId), { method: "POST", body: form });
}

describe("limits", () => {
  test("types are read from the bytes, not trusted from the name", () => {
    expect(checkWorkFile("notes.md", text("# Notes\n"))).toMatchObject({
      ok: true,
      mediaType: "text/markdown",
    });
    expect(checkWorkFile("shot.png", PNG)).toMatchObject({ ok: true, mediaType: "image/png" });
    expect(checkWorkFile("shot.png", text("not a picture"))).toMatchObject({ ok: false });
    expect(checkWorkFile("data.bin", new Uint8Array([0, 1, 2, 3]))).toMatchObject({
      ok: false,
      refusal: { reason: "type" },
    });
  });

  test("pages and scripts that a browser would run are refused", () => {
    for (const name of ["page.html", "logo.svg", "app.js", "feed.xml"])
      expect(checkWorkFile(name, text("<svg onload=alert(1)>"))).toMatchObject({
        ok: false,
        refusal: { reason: "type" },
      });
  });

  test("empty and oversized files are refused", () => {
    expect(checkWorkFile("a.txt", new Uint8Array())).toMatchObject({
      refusal: { reason: "empty" },
    });
    expect(checkWorkFile("a.txt", new Uint8Array(WORK_FILE_MAX_BYTES + 1).fill(65))).toMatchObject({
      refusal: { reason: "size" },
    });
  });

  test("a name keeps only its last part, with no hidden or control characters", () => {
    expect(workFileName("../../etc/passwd")).toBe("passwd");
    expect(workFileName("C:\\Users\\ada\\report.pdf")).toBe("report.pdf");
    expect(workFileName(".env")).toBe("env");
    expect(workFileName("a\u0000b.txt")).toBe("ab.txt");
    expect(workFileName("..")).toBeNull();
  });
});

describe("New work form with files", () => {
  test("the files are kept on the item before it starts, and the person can download them", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [
      { name: "report.md", bytes: text("# Q3\nSales went up.\n") },
      { name: "chart.png", bytes: PNG },
    ]);
    const response = await handleWorkFilesRequest(new Request(filesUrl(itemId)), {
      store: db,
      storage,
      principal: ADA,
    });
    expect(response!.status).toBe(200);
    const body = (await response!.json()) as {
      canAdd: boolean;
      inputs: { filename: string; url: string; addedByName: string }[];
      outputs: unknown[];
    };
    expect(body.canAdd).toBe(true);
    expect(body.inputs.map((file) => [file.filename, file.addedByName])).toEqual([
      ["report.md", "Ada"],
      ["chart.png", "Ada"],
    ]);
    expect(body.outputs).toEqual([]);
    const download = await handleWorkFilesRequest(
      new Request(`http://paws.test${body.inputs[0]!.url}`),
      { store: db, storage, principal: BEA },
    );
    expect(download!.status).toBe(200);
    expect(await download!.text()).toBe("# Q3\nSales went up.\n");
    expect(download!.headers.get("content-disposition")).toStartWith("attachment;");
    expect(download!.headers.get("content-security-policy")).toContain("sandbox");
    expect(download!.headers.get("x-content-type-options")).toBe("nosniff");
    const picture = await handleWorkFilesRequest(
      new Request(`http://paws.test${body.inputs[1]!.url}`),
      { store: db, storage, principal: ADA },
    );
    expect(picture!.headers.get("content-disposition")).toStartWith("inline;");
    expect(picture!.headers.get("content-type")).toBe("image/png");
  });

  test("a refused file saves no work", async () => {
    const { db, storage } = await setup();
    const response = await handleWorkRequest(
      workForm("token-x", [{ name: "page.html", bytes: text("<p>hi</p>") }]),
      { store: db, principal: ADA, files: workFormFiles(db, storage) },
    );
    expect(response!.status).toBe(400);
    expect(((await response!.json()) as { error: string }).error).toContain("page.html");
    expect(await rows(db, sql`SELECT id FROM work_item`)).toEqual([]);
  });

  test("a retry with the same token starts one item and keeps one copy of each file", async () => {
    const { db, storage } = await setup();
    const files = [{ name: "report.md", bytes: text("# Q3\n") }];
    const first = await start(db, storage, files);
    const again = await handleWorkRequest(workForm("token-1", files), {
      store: db,
      principal: ADA,
      files: workFormFiles(db, storage),
    });
    expect(again!.status).toBe(200);
    expect(((await again!.json()) as { itemId: string }).itemId).toBe(first);
    expect(await listWorkItemFiles(db, first, "input")).toHaveLength(1);
  });

  test("a Paws with no place for files refuses files but still takes the form", async () => {
    const { db } = await setup();
    const refused = await handleWorkRequest(
      workForm("token-a", [{ name: "report.md", bytes: text("# Q3\n") }]),
      { store: db, principal: ADA },
    );
    expect(refused!.status).toBe(503);
    const plain = await handleWorkRequest(workForm("token-b", []), { store: db, principal: ADA });
    expect(plain!.status).toBe(201);
  });
});

describe("files route", () => {
  test("the owner and admins can add files; others who can see them cannot", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const options = (who: WorkspacePrincipal) => ({ store: db, storage, principal: who });
    const file = [{ name: "notes.txt", bytes: text("remember the edge case") }];
    expect((await handleWorkFilesRequest(upload(itemId, file), options(BEA)))!.status).toBe(403);
    expect((await handleWorkFilesRequest(upload(itemId, file), options(OLA)))!.status).toBe(403);
    expect((await handleWorkFilesRequest(upload(itemId, file), options(ROOT)))!.status).toBe(201);
    const added = await handleWorkFilesRequest(
      upload(itemId, [{ name: "more.csv", bytes: text("a,b\n1,2\n") }]),
      options(ADA),
    );
    expect(added!.status).toBe(201);
    const body = (await added!.json()) as { inputs: { filename: string; mediaType: string }[] };
    expect(body.inputs.map((entry) => [entry.filename, entry.mediaType])).toEqual([
      ["notes.txt", "text/plain"],
      ["more.csv", "text/csv"],
    ]);
    const list = await handleWorkFilesRequest(new Request(filesUrl(itemId)), options(BEA));
    expect(((await list!.json()) as { canAdd: boolean; reason: string }).canAdd).toBe(false);
  });

  test("work from Linear, another workspace's work and a signed-out person get no files", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "a.txt", bytes: text("a") }]);
    const stranger: WorkspacePrincipal = { ...ADA, workspaceId: "elsewhere" };
    expect(
      (await handleWorkFilesRequest(new Request(filesUrl(itemId)), {
        store: db,
        storage,
        principal: stranger,
      }))!.status,
    ).toBe(404);
    expect(
      (await handleWorkFilesRequest(new Request(filesUrl(itemId)), {
        store: db,
        storage,
        principal: undefined,
      }))!.status,
    ).toBe(401);
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ linearIssueId: "issue-1" })
          .where(eq(q.t.workItem.id, itemId)),
      ),
    );
    const [file] = await listWorkItemFiles(db, itemId, "input");
    expect(
      (await handleWorkFilesRequest(new Request(filesUrl(itemId)), {
        store: db,
        storage,
        principal: ADA,
      }))!.status,
    ).toBe(404);
    expect(
      (await handleWorkFilesRequest(new Request(`http://paws.test/api/work/files/${file!.id}`), {
        store: db,
        storage,
        principal: ADA,
      }))!.status,
    ).toBe(404);
  });

  test("more than ten attached files are refused together", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const many = Array.from({ length: 11 }, (_, index) => ({
      name: `n${index}.txt`,
      bytes: text(`note ${index}`),
    }));
    const response = await handleWorkFilesRequest(upload(itemId, many), {
      store: db,
      storage,
      principal: ADA,
    });
    expect(response!.status).toBe(400);
    expect(await listWorkItemFiles(db, itemId, "input")).toEqual([]);
  });
});

describe("agent", () => {
  test("every attached file reaches the agent's workspace, outside Git, and the prompt names it", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "report.md", bytes: text("# Q3\n") }]);
    const workspace = await directory();
    const loaded = await createWorkFileInputLoader({ store: db, storage, itemId })({
      workspace,
      prompt: "Do the work.",
      signal: new AbortController().signal,
    });
    const path = join(workspace, WORK_FILE_INPUT_DIRECTORY, "report.md");
    expect(loaded.inputFiles.map((file) => [file.path, file.mimeType])).toEqual([
      [path, "text/markdown"],
    ]);
    expect(await readFile(path, "utf8")).toBe("# Q3\n");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(loaded.prompt).toStartWith("Do the work.\n\n");
    expect(loaded.prompt).toContain(`./${WORK_FILE_INPUT_DIRECTORY}/report.md (text/markdown,`);
    expect(WORK_FILE_INPUT_DIRECTORY).toStartWith(".paws-linear-inputs/");
  });

  test("on a remote runner the files travel with the turn and nothing is written here", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "report.md", bytes: text("# Q3\n") }]);
    const loaded = await createWorkFileInputLoader({ store: db, storage, itemId })({
      workspace: "/remote/work/tree",
      prompt: "Do the work.",
      signal: new AbortController().signal,
    });
    expect(loaded.inputFiles.map((file) => file.path)).toEqual([
      `/remote/work/tree/${WORK_FILE_INPUT_DIRECTORY}/report.md`,
    ]);
    expect(new TextDecoder().decode(loaded.inputFiles[0]!.bytes)).toBe("# Q3\n");
  });

  test("an item with no files leaves the prompt as it was", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const loaded = await createWorkFileInputLoader({ store: db, storage, itemId })({
      workspace: await directory(),
      prompt: "Do the work.",
      signal: new AbortController().signal,
    });
    expect(loaded).toEqual({ prompt: "Do the work.", inputFiles: [] });
  });

  test("a file the agent publishes is kept for download on the work item page", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const publisher = createWorkFileArtifactPublisher({
      store: db,
      storage,
      itemId,
      origin: "https://paws.example.test",
    });
    const bytes = text("# Summary\n");
    const published = await publisher.publish(
      {
        path: "out/summary.md",
        displayName: "summary.md",
        mimeType: "text/markdown",
        sizeBytes: bytes.byteLength,
        sha256: "",
        bytes: new Blob([bytes]),
      },
      {
        itemId,
        runId: "run-1",
        worktreePath: "/work",
        role: "implementer" as never,
        signal: new AbortController().signal,
      },
    );
    expect(published.url).toStartWith("https://paws.example.test/api/work/files/");
    const [output] = await listWorkItemFiles(db, itemId, "output");
    expect(output).toMatchObject({ filename: "summary.md", source: "agent" });
    const read = await readWorkItemFile(db, storage, output!.id);
    expect(new TextDecoder().decode(read!.bytes)).toBe("# Summary\n");
    const download = await handleWorkFilesRequest(
      new Request(`http://paws.test/api/work/files/${output!.id}`),
      { store: db, storage, principal: BEA },
    );
    expect(await download!.text()).toBe("# Summary\n");
  });

  test("a page the agent publishes is refused, so no one opens script from Paws", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const result = await addWorkItemFile(db, storage, {
      itemId,
      direction: "output",
      source: "agent",
      filename: "report.html",
      bytes: text("<script>alert(1)</script>"),
    });
    expect(result).toMatchObject({ ok: false, refusal: { reason: "type" } });
    expect(await listWorkItemFiles(db, itemId, "output")).toEqual([]);
  });
});

describe("removing an item's files", () => {
  async function withObjects() {
    const { db, storage } = await setup();
    const objects = createFakeRunFileObjects();
    return { db, objects, storage: { root: storage.root, objects: () => objects } };
  }

  async function startAs(db: Db, storage: WorkFileStorage, token: string, name: string) {
    const response = await handleWorkRequest(workForm(token, [{ name, bytes: text(name) }]), {
      store: db,
      principal: ADA,
      files: workFormFiles(db, storage),
    });
    expect(response!.status).toBe(201);
    return ((await response!.json()) as { itemId: string }).itemId;
  }

  test("removes both rows and their bytes, and leaves another item's files", async () => {
    const { db, objects, storage } = await withObjects();
    const itemId = await startAs(db, storage, "token-a", "notes.txt");
    await addWorkItemFile(db, storage, {
      itemId,
      direction: "output",
      source: "agent",
      filename: "summary.md",
      bytes: text("# Summary\n"),
    });
    const other = await startAs(db, storage, "token-b", "other.txt");
    const [kept] = await listWorkItemFiles(db, other);
    const ours = (await listWorkItemFiles(db, itemId)).map((file) => file.id);
    expect(ours).toHaveLength(2);

    expect(await removeWorkItemFiles(db, storage, itemId)).toBe(2);

    expect(await listWorkItemFiles(db, itemId)).toEqual([]);
    for (const id of ours) expect(await readWorkItemFile(db, storage, id)).toBeNull();
    expect([...objects.objects.keys()].filter((key) => key.includes(itemId))).toEqual([]);
    expect(await rows(db, sql`SELECT id FROM evidence_object`)).toHaveLength(1);
    const read = await readWorkItemFile(db, storage, kept!.id);
    expect(new TextDecoder().decode(read!.bytes)).toBe("other.txt");
  });

  test("an item with no files returns 0", async () => {
    const { db, storage } = await withObjects();
    const itemId = await start(db, storage);
    expect(await removeWorkItemFiles(db, storage, itemId)).toBe(0);
  });

  test("a cancelled item keeps its files", async () => {
    const { db, storage } = await withObjects();
    const itemId = await startAs(db, storage, "token-c", "notes.txt");
    await applyWorkItemEvent(db, itemId, "cancel");
    const [file] = await listWorkItemFiles(db, itemId);
    expect(new TextDecoder().decode((await readWorkItemFile(db, storage, file!.id))!.bytes)).toBe(
      "notes.txt",
    );
  });

  test("the fake records the call and removes the same rows", async () => {
    const { db, storage } = await withObjects();
    const itemId = await startAs(db, storage, "token-d", "notes.txt");
    const other = await startAs(db, storage, "token-e", "other.txt");
    const fake = createFakeWorkItemFileRemoval(db);
    expect(await fake.remove(itemId)).toBe(1);
    expect(fake.calls).toEqual([itemId]);
    expect(await listWorkItemFiles(db, itemId)).toEqual([]);
    expect(await listWorkItemFiles(db, other)).toHaveLength(1);
  });
});
