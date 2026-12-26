import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { ArtifactRejectedError } from "../src/acp";
import { applyWorkItemEvent, type Db } from "../src/db";
import { createFakeRunFileObjects } from "../src/run-files";
import {
  createUploadLimits,
  handleWorkFilesRequest,
  WORK_FILE_DELETE_FORBIDDEN,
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
  removeWorkItemFiles,
  reportRefusedFiles,
  workFileLinks,
  WORK_FILE_INPUT_DIRECTORY,
  WORK_FILE_MAX_BYTES,
  workFileDownloadName,
  workFileName,
  workFileServedType,
} from "../src/work-files";
import { handleWorkRequest, WORK_API_PATH, WORK_PROPOSALS_PATH } from "../src/work-start";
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
  return {
    db,
    storage: { root: await directory(), objects: () => null, secrets: async () => false },
  };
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

async function start(db: Db, storage: WorkFileStorage, files: FormFile[] = []): Promise<string> {
  const response = await handleWorkRequest(workForm(`token-${files.length}`, files), {
    store: db,
    principal: ADA,
    files: workFormFiles(db, storage, createUploadLimits()),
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
    expect(picture!.headers.get("content-disposition")).toStartWith("attachment;");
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
  test("follow-up files require the current visibility key even for the starter", async () => {
    const { db, storage } = await setup();
    const parent = await start(db, storage);
    const child = await start(db, storage, [{ name: "step.txt", bytes: text("private") }]);
    await seed(db, (q) =>
      q.orm
        .insert(q.t.itemFiledIssue)
        .values({
          itemId: parent,
          sourceKind: "item",
          sourceRef: child,
          identifier: child,
          title: "Step",
          started: true,
          filedAt: 1,
        }),
    );
    const [file] = await listWorkItemFiles(db, child, "input");
    for (const url of [filesUrl(child), "http://paws.test/api/work/files/" + file!.id]) {
      const get = async (sessionIds: string[]) =>
        (await handleWorkFilesRequest(new Request(url), {
          store: db,
          storage,
          principal: ADA,
          sessionIds,
        }))!.status;
      expect(await get(["item:" + parent, "item:" + child])).toBe(200);
      expect(await get([])).toBe(404);
    }
  });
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

const fileUrl = (id: string) => `http://paws.test/api/work/files/${id}`;

async function fileIds(db: Db, itemId: string): Promise<Map<string, string>> {
  const files = await listWorkItemFiles(db, itemId, "input");
  return new Map(files.map((file) => [`${file.filename} ${file.mediaType}`, file.id]));
}

async function call(db: Db, storage: WorkFileStorage, request: Request, who = ADA) {
  return (await handleWorkFilesRequest(request, { store: db, storage, principal: who }))!;
}

describe("downloads", () => {
  const HEADERS = {
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
    "accept-ranges": "bytes",
  };

  test("every file downloads as an attachment with its served type and a safe name", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [
      { name: "chart.png", bytes: PNG },
      { name: "note.txt", bytes: text("<script>alert(1)</script>") },
      { name: "notes.md", bytes: text("# Notes\n") },
      { name: "data.json", bytes: text('{"a":1}') },
      { name: "page.html", bytes: PNG },
      { name: "page.html", bytes: text("<p>hi</p>") },
    ]);
    const ids = await fileIds(db, itemId);
    const expected: [string, string, string][] = [
      ["chart.png image/png", "image/png", "chart.png"],
      ["note.txt text/plain", "text/plain; charset=utf-8", "note.txt"],
      ["notes.md text/markdown", "text/plain; charset=utf-8", "notes.md"],
      ["data.json application/json", "text/plain; charset=utf-8", "data.json"],
      ["page.html image/png", "image/png", "page.html.png"],
      ["page.html text/plain", "text/plain; charset=utf-8", "page.html.txt"],
    ];
    for (const [key, type, name] of expected) {
      const response = await call(db, storage, new Request(fileUrl(ids.get(key)!)), BEA);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(type);
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="${name}"; filename*=UTF-8''${name}`,
      );
      for (const [header, value] of Object.entries(HEADERS))
        expect(response.headers.get(header)).toBe(value);
    }
    const script = await call(db, storage, new Request(fileUrl(ids.get("note.txt text/plain")!)));
    expect(await script.text()).toBe("<script>alert(1)</script>");
  });

  test("ranges answer 206 or 416, and HEAD sends no body", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "a.txt", bytes: text("0123456789abcdef") }]);
    const id = [...(await fileIds(db, itemId)).values()][0]!;
    const part = await call(
      db,
      storage,
      new Request(fileUrl(id), { headers: { range: "bytes=0-9" } }),
    );
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 0-9/16");
    expect(await part.text()).toBe("0123456789");
    const past = await call(
      db,
      storage,
      new Request(fileUrl(id), { headers: { range: "bytes=100-" } }),
    );
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */16");
    const head = await call(db, storage, new Request(fileUrl(id), { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("16");
    expect(await head.text()).toBe("");
  });

  test("an unknown, malformed or hidden id answers the same 404, and other methods 405", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "a.txt", bytes: text("a") }]);
    const id = [...(await fileIds(db, itemId)).values()][0]!;
    const stranger: WorkspacePrincipal = { ...ADA, workspaceId: "elsewhere" };
    const answers = [
      await call(db, storage, new Request(fileUrl("01JWXRKF11E000000000000000"))),
      await call(db, storage, new Request(fileUrl("not-an-id"))),
      await call(db, storage, new Request(fileUrl("%E0%A4%A"))),
      await call(db, storage, new Request(fileUrl(id)), stranger),
      await call(db, storage, new Request(fileUrl(id), { method: "DELETE" }), stranger),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.headers.get("location")).toBeNull();
      expect(await answer.json()).toEqual({ error: "Not found." });
    }
    const put = await call(db, storage, new Request(fileUrl(id), { method: "PUT" }));
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, HEAD, DELETE");
  });
});

describe("deleting a file", () => {
  const audits = (db: Db) =>
    rows<{ user_id: string; action: string; subject: string }>(
      db,
      sql`SELECT user_id, action, subject FROM workspace_access_audit WHERE action = 'work_file.deleted'`,
    );

  test("the uploader deletes it from the page and from storage, and one audit record names them", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "a.txt", bytes: text("a") }]);
    const id = [...(await fileIds(db, itemId)).values()][0]!;
    const response = await call(db, storage, new Request(fileUrl(id), { method: "DELETE" }));
    expect(response.status).toBe(204);
    const list = (await (await call(db, storage, new Request(filesUrl(itemId)))).json()) as {
      inputs: unknown[];
    };
    expect(list.inputs).toEqual([]);
    expect(await Bun.file(join(storage.root, id)).exists()).toBe(false);
    expect(await audits(db)).toEqual([
      { user_id: "ada", action: "work_file.deleted", subject: `${itemId}/${id} a.txt` },
    ]);
    expect((await call(db, storage, new Request(fileUrl(id)))).status).toBe(404);
  });

  test("another member gets 403, an admin 204, and an observer 403", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "a.txt", bytes: text("a") }]);
    const id = [...(await fileIds(db, itemId)).values()][0]!;
    const remove = (who: WorkspacePrincipal) =>
      call(db, storage, new Request(fileUrl(id), { method: "DELETE" }), who);
    for (const who of [BEA, OLA]) {
      const refused = await remove(who);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: WORK_FILE_DELETE_FORBIDDEN });
    }
    expect(await audits(db)).toEqual([]);
    expect((await remove(ROOT)).status).toBe(204);
    expect((await audits(db)).map((row) => row.user_id)).toEqual(["root"]);
  });

  test("a file whose bytes are Closeout evidence loses its row and keeps the evidence", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage, [{ name: "shot.png", bytes: PNG }]);
    const id = [...(await fileIds(db, itemId)).values()][0]!;
    await seed(db, (q) =>
      q.orm.insert(q.t.evidence).values({
        id,
        itemId,
        runId: "run-1",
        checkId: "ui",
        attempt: 1,
        mediaType: "image/png",
        sizeBytes: PNG.byteLength,
        sha256: "0".repeat(64),
        displayName: "shot.png",
        headCommit: "abc",
        createdAt: 1,
      }),
    );
    expect((await call(db, storage, new Request(fileUrl(id), { method: "DELETE" }))).status).toBe(
      204,
    );
    expect(await listWorkItemFiles(db, itemId)).toEqual([]);
    expect(await Bun.file(join(storage.root, id)).exists()).toBe(true);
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

  test("the finished message links each published file once, as its newest version", async () => {
    const { db, storage } = await setup();
    const itemId = await start(db, storage);
    const add = async (filename: string, body: string, now: number) => {
      const added = await addWorkItemFile(db, storage, {
        itemId,
        direction: "output",
        source: "agent",
        filename,
        bytes: text(body),
        now,
      });
      if (!added.ok) throw new Error(added.refusal.message);
      return added.file.id;
    };
    await add("shelves [1].csv", "old\n", 1);
    const notes = await add("notes.md", "# Notes\n", 2);
    const newest = await add("shelves [1].csv", "new\n", 3);
    expect(await workFileLinks(db, itemId, "https://paws.example.test")).toEqual([
      `- [shelves \\[1\\].csv](<https://paws.example.test/api/work/files/${newest}>)`,
      `- [notes.md](<https://paws.example.test/api/work/files/${notes}>)`,
    ]);
    expect(await workFileLinks(db, itemId, null)).toContain(
      `- [notes.md](</api/work/files/${notes}>)`,
    );
  });

  test("a refused or failed upload is reported and still fails for the agent", async () => {
    const reported: string[] = [];
    const publish = (error: Error, signal = new AbortController().signal) =>
      reportRefusedFiles(
        {
          async publish() {
            throw error;
          },
        },
        async (message) => reported.push(message),
      ).publish(
        {
          path: "a.zip",
          displayName: "a.zip",
          mimeType: "application/zip",
          sizeBytes: 1,
          sha256: "",
          bytes: new Blob(["a"]),
        },
        {
          itemId: "item",
          runId: "run",
          worktreePath: "/work",
          role: "implementer" as never,
          signal,
        },
      );
    await expect(publish(new ArtifactRejectedError("Paws can't keep a.zip."))).rejects.toThrow(
      "can't keep",
    );
    await expect(publish(new Error("disk /srv/private is full"))).rejects.toThrow("disk");
    await expect(publish(new Error("stopped"), AbortSignal.abort())).rejects.toThrow("stopped");
    expect(reported).toEqual([
      "a.zip was not saved. Paws can't keep a.zip.",
      "a.zip was not saved, because the upload failed.",
    ]);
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

describe("removing an item's files", () => {
  async function withObjects() {
    const { db, storage } = await setup();
    const objects = createFakeRunFileObjects();
    return {
      db,
      objects,
      storage: { root: storage.root, objects: () => objects, secrets: async () => false },
    };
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

  test("dismissing a proposal removes its files", async () => {
    const { db, storage } = await withObjects();
    const options = { store: db, principal: ADA, files: workFormFiles(db, storage) };
    const send = (body: unknown) =>
      handleWorkRequest(
        new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        options,
      );
    const saved = await send({ ...work("dismiss-token"), repository: null });
    expect(saved!.status).toBe(201);
    const { itemId } = (await saved!.json()) as { itemId: string };
    const uploaded = await handleWorkFilesRequest(
      upload(itemId, [{ name: "notes.txt", bytes: text("notes") }]),
      { store: db, storage, principal: ADA },
    );
    expect(uploaded!.status).toBe(201);
    expect((await send({ itemId, version: 0, action: "dismiss" }))!.status).toBe(200);
    expect(await listWorkItemFiles(db, itemId)).toEqual([]);
  });

  test("an upload that finishes after dismissal leaves no file or bytes on the proposal", async () => {
    const { db, objects, storage } = await withObjects();
    const options = { store: db, principal: ADA, files: workFormFiles(db, storage) };
    const send = (body: unknown) =>
      handleWorkRequest(
        new Request(`http://paws.test${WORK_PROPOSALS_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        options,
      );
    const saved = await send({ ...work("late-upload-token"), repository: null });
    expect(saved!.status).toBe(201);
    const { itemId } = (await saved!.json()) as { itemId: string };
    const held = await heldUpload(itemId, [{ name: "late.txt", bytes: text("late") }]);
    const uploading = handleWorkFilesRequest(held.request, {
      store: db,
      storage,
      principal: ADA,
    });
    await waitFor(() => held.state.read, { what: "the upload starts reading" });
    expect((await send({ itemId, version: 0, action: "dismiss" }))!.status).toBe(200);
    held.finish();
    expect((await uploading)!.status).toBe(400);
    expect(await listWorkItemFiles(db, itemId)).toEqual([]);
    expect([...objects.objects.keys()].filter((key) => key.includes(itemId))).toEqual([]);
  });
});

/* Invariant: An upload whose body reports when it is first read, and holds its last bytes until finished. */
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
    const archive = [{ name: "a.zip", bytes: ZIP }];
    expect((await handleWorkFilesRequest(upload(itemId, archive), options))!.status).toBe(400);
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
