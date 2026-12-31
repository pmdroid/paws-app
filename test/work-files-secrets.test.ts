import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  mcpGrantSteps,
  mcpTokenSteps,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import { FakeMcpTokenScanner, revokeTokensInText } from "../src/mcp-oauth";
import { createFakeRunFileObjects } from "../src/run-files";
import {
  addWorkItemFile,
  createFakeWorkFileStorage,
  createWorkFileArtifactPublisher,
  handleWorkFilesRequest,
  listWorkItemFiles,
  type WorkFileStorage,
} from "../src/work-files";
import { saveAndStartWork } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { rows, tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { MCP_ADDRESS } from "./signed-in-plugins";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0)) await close();
});

const SECRET_MESSAGE =
  "This file contains a Paws token. The agent's access was ended. Remove the token and upload again.";
const CHECK_MESSAGE = "The file could not be checked. Try again.";
const NOW = 1_000_000_000_000;
const ADA: WorkspacePrincipal = {
  workspaceId: "workspace",
  userId: "ada",
  role: "member",
  authenticatedAt: 1,
  teamIds: [],
};
const text = (value: string) => new TextEncoder().encode(value);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = text("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n");

function pawsToken(prefix: "pawsat_" | "pawsrt_"): string {
  const head = `${prefix}${randomBytes(32).toString("base64url")}`;
  return `${head}${createHash("sha256").update(head).digest().subarray(0, 4).toString("base64url")}`;
}

async function setup() {
  const { db, close } = await tempStore();
  cleanups.push(close);
  const root = await mkdtemp(join(tmpdir(), "paws-work-files-secrets-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "workspace", linearOrganizationId: "org", name: "Acme", createdAt: 1 }),
    (q) =>
      q.orm
        .insert(q.t.workspaceUser)
        .values({ id: "ada", linearUserId: "linear-ada", name: "Ada", email: "ada@example.test" }),
    (q) =>
      q.orm.insert(q.t.workspaceMember).values({
        workspaceId: "workspace",
        userId: "ada",
        role: "member",
        source: "manual" as const,
        active: 1,
        checkedAt: 1,
      }),
  );
  const result = await saveAndStartWork(db, {
    actor: { workspaceId: "workspace", userId: "ada" },
    title: "Summarise the report",
    brief: "Read the attached report and write a summary.",
    idempotencyKey: "start-ada",
    now: 1_000,
  });
  if (!result.ok) throw new Error(result.refusal.message);
  const objects = createFakeRunFileObjects();
  return { db, root, objects, itemId: result.item.id };
}

function scanner(found: boolean | Error) {
  const calls: string[] = [];
  return {
    calls,
    async secrets(value: string) {
      calls.push(value);
      if (found instanceof Error) throw found;
      return found;
    },
  };
}

function add(
  db: Db,
  storage: WorkFileStorage,
  itemId: string,
  filename: string,
  bytes: Uint8Array,
) {
  return addWorkItemFile(db, storage, {
    itemId,
    direction: "input",
    source: "person",
    filename,
    bytes,
    addedBy: "ada",
  });
}

async function expectNothingStored(
  db: Db,
  root: string,
  objects: ReturnType<typeof createFakeRunFileObjects>,
) {
  expect(await rows(db, sql`SELECT id FROM work_item_file`)).toEqual([]);
  expect(await rows(db, sql`SELECT id FROM evidence_object`)).toEqual([]);
  expect(objects.objects.size).toBe(0);
  expect(await readdir(root)).toEqual([]);
}

function upload(itemId: string, files: { name: string; bytes: Uint8Array }[]): Request {
  const form = new FormData();
  for (const file of files) form.append("file", new File([file.bytes], file.name), file.name);
  return new Request(`http://paws.test/api/work/files?item=${itemId}`, {
    method: "POST",
    body: form,
  });
}

describe("text files with a Paws token", () => {
  test("a markdown file with a token is refused and nothing is kept", async () => {
    const { db, root, objects, itemId } = await setup();
    const scan = scanner(true);
    const storage = { root, objects: () => objects, secrets: scan.secrets };
    const body = `# Notes\n\nAuthorization: Bearer ${pawsToken("pawsat_")}\n`;
    const result = await add(db, storage, itemId, "notes.md", text(body));
    expect(result).toEqual({ ok: false, refusal: { reason: "secret", message: SECRET_MESSAGE } });
    expect(scan.calls).toEqual([body]);
    await expectNothingStored(db, root, objects);
  });

  test("a markdown file without a token is stored", async () => {
    const { db, root, objects, itemId } = await setup();
    const scan = scanner(false);
    const result = await add(
      db,
      { root, objects: () => objects, secrets: scan.secrets },
      itemId,
      "notes.md",
      text("# Notes\n"),
    );
    expect(result).toMatchObject({ ok: true, file: { mediaType: "text/markdown" } });
    expect(scan.calls).toEqual(["# Notes\n"]);
  });

  test("pictures and PDFs are stored without a scan", async () => {
    const { db, root, objects, itemId } = await setup();
    const scan = scanner(true);
    const storage = { root, objects: () => objects, secrets: scan.secrets };
    expect(await add(db, storage, itemId, "shot.png", PNG)).toMatchObject({ ok: true });
    expect(await add(db, storage, itemId, "paper.pdf", PDF)).toMatchObject({ ok: true });
    expect(scan.calls).toEqual([]);
  });

  test("a scanner that throws refuses the file, and the journal names no token", async () => {
    const { db, root, objects, itemId } = await setup();
    const token = pawsToken("pawsat_");
    const lines: string[] = [];
    cleanups.push(setJournalSink((line) => lines.push(line)));
    const scan = scanner(new Error(`lookup failed for ${token}`));
    const result = await add(
      db,
      { root, objects: () => objects, secrets: scan.secrets },
      itemId,
      "notes.md",
      text(`token ${token}`),
    );
    expect(result).toEqual({
      ok: false,
      refusal: { reason: "secret_check", message: CHECK_MESSAGE },
    });
    await expectNothingStored(db, root, objects);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(token);
  });

  test("a store built without a scanner refuses text and keeps pictures and PDFs", async () => {
    const { db, root, objects, itemId } = await setup();
    const storage = { root, objects: () => objects };
    for (const [name, body] of [
      ["notes.md", "# Notes\n"],
      ["data.json", '{"a":1}'],
      ["table.csv", "a,b\n1,2\n"],
    ] as const)
      expect(await add(db, storage, itemId, name, text(body))).toEqual({
        ok: false,
        refusal: { reason: "secret_check", message: CHECK_MESSAGE },
      });
    await expectNothingStored(db, root, objects);
    expect(await add(db, storage, itemId, "shot.png", PNG)).toMatchObject({ ok: true });
    expect(await add(db, storage, itemId, "paper.pdf", PDF)).toMatchObject({ ok: true });
  });

  test("the fake storage scans with a scanner that finds nothing and records the call", async () => {
    const { db, root, objects, itemId } = await setup();
    const storage = createFakeWorkFileStorage({ root, objects: () => objects });
    expect(await add(db, storage, itemId, "notes.md", text("# Notes\n"))).toMatchObject({
      ok: true,
    });
    expect(storage.scanned).toEqual(["# Notes\n"]);
  });

  test("an upload on the work item page is refused with the fixed message and keeps no file", async () => {
    const { db, root, objects, itemId } = await setup();
    const token = pawsToken("pawsrt_");
    const storage = createFakeWorkFileStorage({
      root,
      objects: () => objects,
      secrets: async (value) => value.includes(token),
    });
    const response = await handleWorkFilesRequest(
      upload(itemId, [
        { name: "clean.md", bytes: text("# Clean\n") },
        { name: "leak.md", bytes: text(`refresh ${token}\n`) },
      ]),
      { store: db, storage, principal: ADA },
    );
    expect(response!.status).toBe(400);
    const answer = await response!.text();
    expect(JSON.parse(answer)).toEqual({ error: SECRET_MESSAGE });
    expect(answer).not.toContain(token);
    expect(storage.scanned).toHaveLength(2);
    await expectNothingStored(db, root, objects);
  });

  test("a file the agent produces with a token is refused the same way", async () => {
    const { db, root, objects, itemId } = await setup();
    const storage = createFakeWorkFileStorage({
      root,
      objects: () => objects,
      secrets: async () => true,
    });
    const publisher = createWorkFileArtifactPublisher({ store: db, storage, itemId, origin: null });
    const bytes = text(`# Summary\n${pawsToken("pawsat_")}\n`);
    const published = publisher.publish(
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
    await expect(published).rejects.toThrow(SECRET_MESSAGE);
    expect(await listWorkItemFiles(db, itemId, "output")).toEqual([]);
    expect(storage.scanned).toHaveLength(1);
  });

  test("the fake token scanner ends a seeded connection whose token was uploaded", async () => {
    const { db, root, objects, itemId } = await setup();
    const fake = new FakeMcpTokenScanner();
    const access = pawsToken("pawsat_");
    fake.seed({ id: "G1", tokens: [access, pawsToken("pawsrt_")], expiresAt: NOW + 1_000 });
    const storage = {
      root,
      objects: () => objects,
      secrets: (value: string) => fake.revokeTokensInText(value, NOW),
    };
    const response = await handleWorkFilesRequest(
      upload(itemId, [{ name: "notes.md", bytes: text(`use ${access}`) }]),
      { store: db, storage, principal: ADA },
    );
    expect(((await response!.json()) as { error: string }).error).toBe(SECRET_MESSAGE);
    expect(fake.revokedReason("G1")).toBe("token_exposed");
    expect(fake.tokenWorks(access, NOW)).toBe(false);
  });

  test("an uploaded live access token revokes its whole connection, with no token in an audit or journal line", async () => {
    const { db, root, objects, itemId } = await setup();
    const client = "https://client.example/metadata.json";
    const access = pawsToken("pawsat_");
    const refresh = pawsToken("pawsrt_");
    const hash = (token: string) => createHash("sha256").update(token).digest("hex");
    await db.run(function* (q) {
      yield* upsertMcpClientSteps(q, {
        workspaceId: "workspace",
        clientId: client,
        kind: "cimd",
        name: "Example client",
        redirectUris: ["https://client.example/callback"],
        createdAt: 0,
        metadataFetchedAt: 0,
      });
      yield* createMcpGrantSteps(q, {
        address: MCP_ADDRESS,
        id: "G1",
        workspaceId: "workspace",
        userId: "ada",
        clientId: client,
        label: "Connection G1",
        scopes: ["paws:runtime:read"],
        repositories: null,
        expiresAt: NOW + 90 * 86_400_000,
        now: NOW,
      });
      for (const [token, kind] of [
        [access, "access"],
        [refresh, "refresh"],
      ] as const)
        yield* insertMcpTokenSteps(q, {
          tokenHash: hash(token),
          grantId: "G1",
          kind,
          expiresAt: NOW + 3_600_000,
          now: NOW,
        });
    });
    const lines: string[] = [];
    cleanups.push(setJournalSink((line) => lines.push(line)));
    const storage = {
      root,
      objects: () => objects,
      secrets: (value: string) => revokeTokensInText(db, value, NOW + 1_000),
    };
    const response = await handleWorkFilesRequest(
      upload(itemId, [
        { name: "notes.md", bytes: text(`curl -H "Authorization: Bearer ${access}"`) },
      ]),
      { store: db, storage, principal: ADA },
    );
    expect(response!.status).toBe(400);
    expect(((await response!.json()) as { error: string }).error).toBe(SECRET_MESSAGE);
    const grant = await db.run((q) => mcpGrantSteps(q, "G1"));
    expect(grant?.revokedReason).toBe("token_exposed");
    for (const token of [access, refresh])
      expect((await db.run((q) => mcpTokenSteps(q, hash(token))))?.revokedAt).not.toBeNull();
    const subjects = await rows<{ subject: string }>(
      db,
      sql`SELECT subject FROM workspace_access_audit`,
    );
    expect(subjects.map((row) => row.subject)).toContain("G1");
    for (const { subject } of subjects) {
      expect(subject).not.toContain(access);
      expect(subject).not.toContain(refresh);
    }
    for (const line of lines) expect(line).not.toContain(access);
    await expectNothingStored(db, root, objects);
  });
});
