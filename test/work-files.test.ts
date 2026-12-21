import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db";
import {
  createUploadLimits,
  handleWorkFilesRequest,
  workFormFiles,
  type WorkFileStorage,
} from "../src/work-files";
import {
  addWorkItemFile,
  checkWorkFile,
  createWorkFileArtifactPublisher,
  createWorkFileInputLoader,
  listWorkItemFiles,
  readWorkItemFile,
  WORK_FILE_INPUT_DIRECTORY,
  WORK_FILE_MAX_BYTES,
  workFileName,
} from "../src/work-files";
import { handleWorkRequest, WORK_API_PATH } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { rows, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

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

/** An upload whose body reports when it is first read, and holds its last bytes until finished. */
async function heldUpload(itemId: string, files: { name: string; bytes: Uint8Array }[]) {
  const form = new FormData();
  for (const file of files) form.append("file", new File([file.bytes], file.name), file.name);
  const encoded = new Request(filesUrl(itemId), { method: "POST", body: form });
  const type = encoded.headers.get("content-type")!;
  const bytes = new Uint8Array(await encoded.arrayBuffer());
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const state = { read: false, sent: 0 };
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        state.read = true;
        if (state.sent === 0) {
          state.sent = 1;
          controller.enqueue(bytes.slice(0, 8));
          return;
        }
        await finished;
        controller.enqueue(bytes.slice(8));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request(filesUrl(itemId), {
    method: "POST",
    body,
    headers: { "content-type": type },
  });
  return { request, state, finish };
}

describe("upload limits", () => {
  const note = (index: number) => [{ name: `n${index}.txt`, bytes: text(`note ${index}`) }];

  function clock() {
    let at = 1_000_000;
    return { now: () => at, advance: (ms: number) => (at += ms) };
  }

  test("the 121st file in an hour is refused unread, other members still upload, and the hour passes", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const time = clock();
    const uploads = createUploadLimits({ now: time.now });
    for (let index = 0; index < 120; index++) uploads.rate.take("workspace:ada");
    const held = await heldUpload(itemId, note(1));
    const refused = await handleWorkFilesRequest(held.request, {
      store: db,
      storage,
      principal: ADA,
      uploads,
    });
    expect(refused!.status).toBe(429);
    expect(Number(refused!.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused!.json()).toEqual({ error: "Too many uploads. Try again later." });
    expect(held.state.read).toBe(false);
    const other = await handleWorkFilesRequest(upload(itemId, note(2)), {
      store: db,
      storage,
      principal: ROOT,
      uploads,
    });
    expect(other!.status).toBe(201);
    time.advance(60 * 60_000 + 1);
    const later = await handleWorkFilesRequest(upload(itemId, note(3)), {
      store: db,
      storage,
      principal: ADA,
      uploads,
    });
    expect(later!.status).toBe(201);
  });

  test("a New work form whose files don't fit the hour saves no work", async () => {
    const { db, storage } = await setup();
    const uploads = createUploadLimits({ now: clock().now });
    for (let index = 0; index < 118; index++) uploads.rate.take("workspace:ada");
    const files = Array.from({ length: 5 }, (_, index) => note(index)[0]!);
    const response = await handleWorkRequest(workForm("token-5", files), {
      store: db,
      principal: ADA,
      files: workFormFiles(db, storage, uploads),
    });
    expect(response!.status).toBe(429);
    expect(response!.headers.get("retry-after")).not.toBeNull();
    expect(await response!.json()).toEqual({ error: "Too many uploads. Try again later." });
    expect(await rows(db, sql`SELECT id FROM work_item`)).toEqual([]);
  });

  test("a fifth upload while four are read is refused, and the next after one finishes is taken", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const uploads = createUploadLimits({ now: clock().now });
    const options = { store: db, storage, principal: ADA, uploads };
    const held = await Promise.all([1, 2, 3, 4].map((index) => heldUpload(itemId, note(index))));
    const answers = held.map((one) => handleWorkFilesRequest(one.request, options));
    await waitFor(() => held.every((one) => one.state.read), { what: "four uploads read" });
    const fifth = await heldUpload(itemId, note(5));
    const busy = await handleWorkFilesRequest(fifth.request, options);
    expect(busy!.status).toBe(429);
    expect(busy!.headers.get("retry-after")).toBe("5");
    expect(await busy!.json()).toEqual({
      error: "Too many uploads at once. Try again in a few seconds.",
    });
    expect(fifth.state.read).toBe(false);
    held[0]!.finish();
    expect((await answers[0])!.status).toBe(201);
    const next = await handleWorkFilesRequest(upload(itemId, note(6)), options);
    expect(next!.status).toBe(201);
    for (const one of held) one.finish();
    expect((await Promise.all(answers)).map((answer) => answer!.status)).toEqual([
      201, 201, 201, 201,
    ]);
  });

  test("an upload refused for its type gives back its slot", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const uploads = createUploadLimits({ now: clock().now, slots: 1 });
    const options = { store: db, storage, principal: ADA, uploads };
    const page = [{ name: "page.html", bytes: text("<p>hi</p>") }];
    expect((await handleWorkFilesRequest(upload(itemId, page), options))!.status).toBe(400);
    expect((await handleWorkFilesRequest(upload(itemId, note(1)), options))!.status).toBe(201);
  });

  test("files sent together keep the order they were attached in", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const files = Array.from({ length: 6 }, (_, index) => note(index)[0]!);
    const response = await handleWorkFilesRequest(upload(itemId, files), {
      store: db,
      storage,
      principal: ADA,
      now: () => 5_000,
    });
    expect(response!.status).toBe(201);
    const stored = await listWorkItemFiles(db, itemId, "input");
    expect(stored.map((file) => file.filename)).toEqual(files.map((file) => file.name));
  });

  test("a request refused for access answers as before and counts nothing", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const uploads = createUploadLimits({ now: clock().now });
    for (let index = 0; index < 119; index++) uploads.rate.take("workspace:bea");
    const response = await handleWorkFilesRequest(upload(itemId, note(1)), {
      store: db,
      storage,
      principal: BEA,
      uploads,
    });
    expect(response!.status).toBe(403);
    expect(uploads.rate.check("workspace:bea")).toEqual({ allowed: true });
  });
});
