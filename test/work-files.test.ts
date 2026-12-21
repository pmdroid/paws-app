import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db";
import { handleWorkFilesRequest, workFormFiles, type WorkFileStorage } from "../src/work-files";
import {
  addWorkItemFile,
  checkWorkFile,
  createWorkFileArtifactPublisher,
  createWorkFileInputLoader,
  listWorkItemFiles,
  readWorkItemFile,
  WORK_FILE_INPUT_DIRECTORY,
  WORK_FILE_MAX_BYTES,
  workFileDownloadName,
  workFileName,
  workFileServedType,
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

type FormFile = { name: string; bytes: Uint8Array; type?: string };

function workForm(token: string, files: FormFile[]): Request {
  const form = new FormData();
  form.set("work", JSON.stringify(work(token)));
  for (const file of files)
    form.append("file", new File([file.bytes], file.name, { type: file.type ?? "" }), file.name);
  return new Request(`http://paws.test${WORK_API_PATH}`, { method: "POST", body: form });
}

/** Starts native work as Ada through the New work form, with these files. */
async function start(db: Db, storage: WorkFileStorage, files: FormFile[] = []): Promise<string> {
  const response = await handleWorkRequest(workForm(`token-${files.length}`, files), {
    store: db,
    principal: ADA,
    files: workFormFiles(db, storage),
  });
  expect(response!.status).toBe(201);
  return ((await response!.json()) as { itemId: string }).itemId;
}

const filesUrl = (itemId: string) => `http://paws.test/api/work/files?item=${itemId}`;

function upload(itemId: string, files: FormFile[]): Request {
  const form = new FormData();
  for (const file of files)
    form.append("file", new File([file.bytes], file.name, { type: file.type ?? "" }), file.name);
  return new Request(filesUrl(itemId), { method: "POST", body: form });
}

const octets = (...values: (number | string)[]) =>
  new Uint8Array(
    values.flatMap((value) =>
      typeof value === "string" ? [...value].map((character) => character.charCodeAt(0)) : [value],
    ),
  );
/** A minimal EBML header that names its document type. */
const ebml = (docType: string) =>
  octets(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x80 | docType.length, docType);
const ZIP = octets("PK", 3, 4, 20, 0, 0, 0);

describe("limits", () => {
  test("each stored type is recognised from a minimal sample", () => {
    const samples: [string, Uint8Array, string][] = [
      ["a.txt", text("plain"), "text/plain"],
      ["a.md", text("# Notes\n"), "text/markdown"],
      ["a.markdown", text("# Notes\n"), "text/markdown"],
      ["a.pdf", text("%PDF-1.7\n"), "application/pdf"],
      ["a.png", PNG, "image/png"],
      ["a.jpg", octets(0xff, 0xd8, 0xff, 0xe0), "image/jpeg"],
      ["a.webp", octets("RIFF", 0, 0, 0, 0, "WEBPVP8 "), "image/webp"],
      ["a.gif", text("GIF89a"), "image/gif"],
      ["old.gif", text("GIF87a"), "image/gif"],
      ["a.mp4", octets(0, 0, 0, 0x18, "ftypisom"), "video/mp4"],
      ["a.webm", ebml("webm"), "video/webm"],
      ["a.json", text('{"a":1}'), "application/json"],
      ["a.CSV", text("a,b\n1,2\n"), "text/csv"],
    ];
    for (const [name, sample, mediaType] of samples)
      expect([name, checkWorkFile(name, sample)]).toMatchObject([name, { ok: true, mediaType }]);
  });

  test("magic bytes win over the name, and text is only told apart by its name", () => {
    expect(checkWorkFile("notes.txt", PNG)).toMatchObject({ ok: true, mediaType: "image/png" });
    expect(checkWorkFile("shot.png", text("not a picture"))).toMatchObject({
      ok: true,
      mediaType: "text/plain",
    });
    for (const name of ["page.html", "logo.svg", "build.log", "fix.patch", "app.ts", "README"])
      expect(checkWorkFile(name, text("<svg onload=alert(1)>"))).toMatchObject({
        ok: true,
        mediaType: "text/plain",
      });
  });

  test("archives, binary text and other media are refused", () => {
    for (const name of ["report.txt", "report.docx", "sheet.xlsx", "a.zip"])
      for (const header of [ZIP, octets("PK", 5, 6, 0, 0), octets("PK", 7, 8, 0, 0)])
        expect(checkWorkFile(name, header)).toMatchObject({
          ok: false,
          refusal: { reason: "type" },
        });
    for (const sample of [text("a,b\u0000\n"), octets(0x61, 0xc3, 0x28), ebml("matroska")])
      expect(checkWorkFile("data.csv", sample)).toMatchObject({
        ok: false,
        refusal: { reason: "type" },
      });
  });

  test("text is served as plain text, and a download name ends with its type's extension", () => {
    for (const type of ["text/plain", "text/markdown", "text/csv", "application/json"])
      expect(workFileServedType(type)).toBe("text/plain; charset=utf-8");
    expect(workFileServedType("image/png")).toBe("image/png");
    expect(workFileDownloadName("page.html", "text/plain")).toBe("page.html.txt");
    expect(workFileDownloadName("notes.txt", "image/png")).toBe("notes.txt.png");
    expect(workFileDownloadName("page.html", "image/png")).toBe("page.html.png");
    expect(workFileDownloadName("photo.JPEG", "image/jpeg")).toBe("photo.JPEG");
    expect(workFileDownloadName("plan.markdown", "text/markdown")).toBe("plan.markdown");
    expect(workFileDownloadName("README", "text/plain")).toBe("README.txt");
    expect(workFileDownloadName("data.json", "text/plain")).toBe("data.json.txt");
  });

  test("empty and oversized files are refused", () => {
    expect(checkWorkFile("a.txt", new Uint8Array())).toMatchObject({
      refusal: { reason: "empty" },
    });
    expect(checkWorkFile("a.txt", new Uint8Array(WORK_FILE_MAX_BYTES + 1).fill(65))).toMatchObject({
      refusal: { reason: "size" },
    });
  });

  test("a name with a path, a control or a direction character is refused, not cleaned", () => {
    const refused = [
      "",
      "a".repeat(256),
      "a\nb.txt",
      "../passwd",
      "C:\\report.pdf",
      ".",
      "..",
      "a\u0000b.txt",
      "a\u0085b.txt",
      "a\u2028b.txt",
      "a\u2029b.txt",
      "invoice\u202Etxt.exe",
      "a\u2066b.txt",
    ];
    for (const name of refused) {
      expect([name, workFileName(name)]).toEqual([name, null]);
      expect(checkWorkFile(name, text("x"))).toMatchObject({ refusal: { reason: "name" } });
    }
    for (const name of ["a".repeat(255), "Q3 report.md", "Résumé café.txt", "notes 🐕.md", ".env"])
      expect(workFileName(name)).toBe(name);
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
      workForm("token-x", [{ name: "report.txt", bytes: ZIP }]),
      { store: db, principal: ADA, files: workFormFiles(db, storage) },
    );
    expect(response!.status).toBe(400);
    expect(((await response!.json()) as { error: string }).error).toContain("report.txt");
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

  test("a declared type that differs from the bytes is ignored on either upload", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [
      { name: "notes.txt", bytes: PNG, type: "text/plain" },
      { name: "page.html", bytes: text("<p>hi</p>"), type: "text/html" },
    ]);
    const added = await handleWorkFilesRequest(
      upload(itemId, [{ name: "clip.png", bytes: text("a,b\n"), type: "image/png" }]),
      { store: db, storage, principal: ADA },
    );
    expect(added!.status).toBe(201);
    const stored = await listWorkItemFiles(db, itemId, "input");
    expect(stored.map((file) => [file.filename, file.mediaType])).toEqual([
      ["notes.txt", "image/png"],
      ["page.html", "text/plain"],
      ["clip.png", "text/plain"],
    ]);
    const picture = await handleWorkFilesRequest(
      new Request(`http://paws.test/api/work/files/${stored[0]!.id}`),
      { store: db, storage, principal: ADA },
    );
    expect(picture!.headers.get("content-type")).toBe("image/png");
    expect(picture!.headers.get("content-disposition")).toContain('filename="notes.txt.png"');
  });

  test("files sent together keep the order they were attached in", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const files = Array.from({ length: 6 }, (_, index) => ({
      name: `note-${index}.txt`,
      bytes: text(`note ${index}`),
    }));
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

  test("a page the agent publishes is kept as plain text and downloads as text", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const result = await addWorkItemFile(db, storage, {
      itemId,
      direction: "output",
      source: "agent",
      filename: "page.html",
      bytes: text("<script>alert(1)</script>"),
    });
    expect(result).toMatchObject({ ok: true, file: { mediaType: "text/plain" } });
    const download = await handleWorkFilesRequest(
      new Request(`http://paws.test/api/work/files/${result.ok ? result.file.id : ""}`),
      { store: db, storage, principal: ADA },
    );
    expect(download!.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(download!.headers.get("content-disposition")).toContain('filename="page.html.txt"');
  });
});
