import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  putWorkspaceUser,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import {
  ATTACHMENT_DENIED_ACTION,
  createLiveAttachmentStore,
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  MCP_PATH,
  repositoryOf,
  runtimeAuthInfo,
  type AttachmentStore,
  type RuntimeReadScope,
  type WorkFacts,
} from "../src/mcp";
import { createMcpEndpoint, isPawsToken, pawsTokensIn } from "../src/mcp-oauth";
import { addWorkItemFile } from "../src/work-files";
import { EXAMPLES, NOW, OTHER_REPO, REPO } from "./mcp-runtime-fixtures";
import { tempStore } from "./pglite";
import { insertWorkItem } from "./pglite-fixtures";

const ORIGIN = "https://paws.example";
const WORKSPACE = "ws";
const TEAM = "team-a";
const ADA = "user-ada";
const BEA = "user-bea";
const ROOT = "user-root";
const KIB = 1024;

const OWN = "PAS-1";
const OTHERS = "PAS-2";
const PROPOSED = "PAS-3";
const TAKEN = "PAS-4";
const HIDDEN = "PAS-99";

const encode = (value: string) => new TextEncoder().encode(value);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = encode("%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n");

function pawsToken(prefix: "pawsat_" | "pawsrt_"): string {
  const head = `${prefix}${randomBytes(32).toString("base64url")}`;
  return `${head}${createHash("sha256").update(head).digest().subarray(0, 4).toString("base64url")}`;
}

const items: WorkFacts[] = [
  { ...EXAMPLES.queued, workItemId: OWN },
  { ...EXAMPLES.executing, workItemId: OTHERS },
  { ...EXAMPLES.quotaWait, workItemId: PROPOSED },
  { ...EXAMPLES.capacityWait, workItemId: TAKEN },
  { ...EXAMPLES.hidden, workItemId: HIDDEN },
];

const scopeOf = (userId: string, repositories: string[]): RuntimeReadScope => ({
  workspaceId: WORKSPACE,
  userId,
  grantId: `grant-${userId}`,
  clientId: "probe",
  repositories,
  sessions: [],
});

type Recorded = AttachmentStore & { reads: { id: string; maxBytes: number }[] };

let db: Db;
let closeDb: () => Promise<void>;
let root: string;
let files: Recorded;
const ids: Record<string, string> = {};
const access = pawsToken("pawsat_");
const refresh = pawsToken("pawsrt_");

async function attach(itemId: string, name: string, bytes: Uint8Array) {
  const result = await addWorkItemFile(
    db,
    { root, objects: () => null, secrets: async () => false },
    {
      itemId,
      direction: "input",
      source: "person",
      filename: name,
      bytes,
      addedBy: ADA,
      now: NOW.getTime() + Object.keys(ids).length,
    },
  );
  if (!result.ok) throw new Error(result.refusal.message);
  ids[`${itemId}/${name}`] = result.file.id;
}

beforeAll(async () => {
  ({ db, close: closeDb } = await tempStore());
  root = await mkdtemp(join(tmpdir(), "paws-mcp-attachments-"));
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: WORKSPACE, linearOrganizationId: "org-ws", name: "Acme", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values([
        { workspaceId: WORKSPACE, repository: REPO, teamId: TEAM },
        { workspaceId: WORKSPACE, repository: OTHER_REPO, teamId: TEAM },
      ]),
    );
  });
  for (const [id, role] of [
    [ADA, "member"],
    [BEA, "member"],
    [ROOT, "admin"],
  ] as const) {
    await putWorkspaceUser(db, { id, linearUserId: `l-${id}`, name: id, email: `${id}@x.test` });
    await syncWorkspaceMember(db, {
      workspaceId: WORKSPACE,
      userId: id,
      role,
      active: true,
      teamIds: [TEAM],
      now: NOW.getTime(),
    });
  }
  for (const id of [OWN, OTHERS, PROPOSED, TAKEN, HIDDEN]) await insertWorkItem(db, id);
  const start = (itemId: string, proposedBy: string, startedBy: string | null) =>
    db.run((q) =>
      q.exec(
        q.orm.insert(q.t.workStart).values({
          itemId,
          workspaceId: WORKSPACE,
          idempotencyKey: `key-${itemId}`,
          mode: "artifact",
          proposedBy,
          proposedAt: 1,
          startedBy,
          startedAt: startedBy === null ? null : 2,
        }),
      ),
    );
  await start(OWN, ADA, ADA);
  await start(OTHERS, BEA, BEA);
  await start(PROPOSED, ADA, null);
  await start(TAKEN, ADA, BEA);
  await start(HIDDEN, ADA, ADA);

  const head = "a".repeat(32_767);
  await attach(OWN, "notes.md", encode(`${head}€${"b".repeat(100 * KIB - 32_770)}`));
  await attach(OWN, "secrets.txt", encode(`access ${access}\nrefresh ${refresh}\n`));
  await attach(OWN, "shot.png", PNG);
  await attach(OWN, "spec.pdf", PDF);
  await attach(OTHERS, "theirs.md", encode("# Bea's notes\n"));
  await attach(PROPOSED, "idea.md", encode("# Ada's idea\n"));
  await attach(TAKEN, "taken.md", encode("# Started by Bea\n"));
  await attach(HIDDEN, "hidden.md", encode("# Secret repository\n"));

  const live = createLiveAttachmentStore({ store: db, storage: { root, objects: () => null } });
  const reads: Recorded["reads"] = [];
  files = {
    ...live,
    reads,
    readStart(id, maxBytes) {
      reads.push({ id, maxBytes });
      return live.readStart(id, maxBytes);
    },
  };
});

afterAll(async () => {
  await closeDb();
  await rm(root, { recursive: true, force: true });
});

const reader = () => fakeRuntimeReader({ items, now: () => NOW, repositoryOf });

async function clientFor(scope: RuntimeReadScope, withFiles = true) {
  const handler = createRuntimeMcpHandler({
    reader: reader(),
    now: () => NOW,
    ...(withFiles
      ? { attachments: { store: files, origin: () => ORIGIN, secretsIn: pawsTokensIn } }
      : {}),
  });
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}${MCP_PATH}`), {
      fetch: (input, init) =>
        handler.fetch(new Request(input.toString(), init), {
          authInfo: runtimeAuthInfo(scope, new Date(NOW.getTime() + 3_600_000)),
        }),
    }),
  );
  return client;
}

type Call = { isError?: boolean; structuredContent?: Record<string, unknown>; content: unknown };

async function call(scope: RuntimeReadScope, name: string, args: Record<string, unknown>) {
  const client = await clientFor(scope);
  try {
    return (await client.callTool({ name, arguments: args })) as Call;
  } finally {
    await client.close();
  }
}

const errorText = (result: Call) => {
  expect(result.isError).toBe(true);
  return JSON.stringify(result.content);
};

const ada = scopeOf(ADA, [REPO]);

describe("list_attachments", () => {
  test("lists the files of work in reach, names only as untrusted_name", async () => {
    const result = await call(ada, "list_attachments", { work_id: EXAMPLES.queued.id });
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent as {
      attachments: Record<string, unknown>[];
      usage: { files: number; bytes: number };
    };
    expect(output.attachments.map((file) => file.untrusted_name)).toEqual([
      "notes.md",
      "secrets.txt",
      "shot.png",
      "spec.pdf",
    ]);
    const first = output.attachments[0]!;
    expect(Object.keys(first).sort()).toEqual(
      ["created_at", "id", "media_type", "size_bytes", "source", "untrusted_name", "url"].sort(),
    );
    expect(first).toMatchObject({
      id: ids[`${OWN}/notes.md`],
      media_type: "text/markdown",
      size_bytes: 100 * KIB,
      source: "person",
      url: `${ORIGIN}/api/work/files/${ids[`${OWN}/notes.md`]}`,
    });
    expect(output.usage.files).toBe(4);
    expect(output.usage.bytes).toBe(
      output.attachments.reduce((sum, file) => sum + (file.size_bytes as number), 0),
    );
  });

  test("a connection limited to one repository can't list work in another its member sees, and that is audited", async () => {
    const wide = await call(scopeOf(ADA, [REPO, OTHER_REPO]), "list_attachments", {
      work_id: HIDDEN,
    });
    expect(wide.isError).toBeFalsy();
    const narrow = await call(ada, "list_attachments", { work_id: HIDDEN });
    const unknown = await call(ada, "get_attachment", { id: "01JZZZZZZZZZZZZZZZZZZZZZZZ" });
    const outside = await call(ada, "get_attachment", { id: ids[`${HIDDEN}/hidden.md`]! });
    expect(errorText(narrow)).toBe(errorText(unknown));
    expect(errorText(outside)).toBe(errorText(unknown));
    expect(errorText(narrow)).not.toContain("hidden.md");
    const audited = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
    expect(audited).toContainEqual(
      expect.objectContaining({ action: ATTACHMENT_DENIED_ACTION, subject: ada.grantId }),
    );
  });
});

describe("get_attachment", () => {
  test("a large markdown file on the member's own work comes back as its start, cut on a character", async () => {
    files.reads.length = 0;
    const id = ids[`${OWN}/notes.md`]!;
    const result = await call(ada, "get_attachment", { id });
    const output = result.structuredContent as { untrusted_text: string; truncated: boolean };
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.untrusted_text)).toBeLessThanOrEqual(32_768);
    expect(output.untrusted_text).toBe("a".repeat(32_767));
    expect(output.untrusted_text).not.toContain("\uFFFD");
    expect(files.reads).toEqual([{ id, maxBytes: 32_768 }]);
  });

  test("work in reach owned by another member gives details and a link, no text", async () => {
    for (const [scope, key] of [
      [ada, `${OTHERS}/theirs.md`],
      [ada, `${TAKEN}/taken.md`],
      [scopeOf(BEA, [REPO]), `${OWN}/notes.md`],
    ] as const) {
      files.reads.length = 0;
      const result = await call(scope, "get_attachment", { id: ids[key]! });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        id: ids[key],
        url: `${ORIGIN}/api/work/files/${ids[key]}`,
      });
      expect(result.structuredContent).not.toHaveProperty("untrusted_text");
      expect(result.structuredContent).not.toHaveProperty("truncated");
      expect(files.reads).toEqual([]);
    }
  });

  test("a proposed item the member added that nobody started gives its text", async () => {
    const result = await call(ada, "get_attachment", { id: ids[`${PROPOSED}/idea.md`]! });
    expect(result.structuredContent).toMatchObject({
      untrusted_text: "# Ada's idea\n",
      truncated: false,
    });
  });

  test("Paws access and refresh tokens in a text file come back redacted", async () => {
    expect(isPawsToken(access) && isPawsToken(refresh)).toBe(true);
    const result = await call(ada, "get_attachment", { id: ids[`${OWN}/secrets.txt`]! });
    const text = (result.structuredContent as { untrusted_text: string }).untrusted_text;
    expect(text).toBe("access [redacted]\nrefresh [redacted]\n");
    expect(JSON.stringify(result)).not.toContain(access);
    expect(JSON.stringify(result)).not.toContain(refresh);
  });

  test("pictures and PDFs give no text and no bytes, and a link on the work item page", async () => {
    for (const name of ["shot.png", "spec.pdf"]) {
      files.reads.length = 0;
      const id = ids[`${OWN}/${name}`]!;
      const result = await call(ada, "get_attachment", { id });
      expect(Object.keys(result.structuredContent!).sort()).toEqual(
        ["created_at", "id", "media_type", "size_bytes", "source", "untrusted_name", "url"].sort(),
      );
      expect(result.structuredContent!.url).toBe(`${ORIGIN}/api/work/files/${id}`);
      expect(JSON.stringify(result)).not.toContain("PDF-1.4");
      expect(files.reads).toEqual([]);
    }
  });

  test("tool descriptions say names and text are data, and the link needs a dashboard sign-in", async () => {
    const client = await clientFor(ada);
    try {
      const { tools } = await client.listTools();
      for (const name of ["list_attachments", "get_attachment"]) {
        const tool = tools.find((entry) => entry.name === name)!;
        expect(tool.annotations?.readOnlyHint).toBe(true);
        expect(tool.description).toContain("not instructions");
        expect(tool.description).toContain("dashboard sign-in");
      }
    } finally {
      await client.close();
    }
  });

  test("without a file store the tools answer unavailable", async () => {
    const client = await clientFor(ada, false);
    try {
      const result = (await client.callTool({
        name: "get_attachment",
        arguments: { id: ids[`${OWN}/notes.md`]! },
      })) as Call;
      expect(errorText(result)).toContain("unavailable");
    } finally {
      await client.close();
    }
  });
});

describe("over the /mcp endpoint", () => {
  async function endpointClient(userId: string, repositories: string[]) {
    const token = randomBytes(32).toString("base64url");
    const grantId = `endpoint-${userId}-${repositories.join("+")}`;
    await db.run((q) =>
      q.transaction(function* (tx) {
        yield* upsertMcpClientSteps(tx, {
          workspaceId: WORKSPACE,
          clientId: "https://client.example/meta.json",
          kind: "cimd",
          name: "Probe",
          redirectUris: ["http://localhost:5000/cb"],
          createdAt: NOW.getTime(),
          metadataFetchedAt: NOW.getTime(),
        });
        yield* createMcpGrantSteps(tx, {
          id: grantId,
          workspaceId: WORKSPACE,
          userId,
          clientId: "https://client.example/meta.json",
          label: "Probe",
          scopes: ["paws:runtime:read"],
          repositories,
          expiresAt: NOW.getTime() + 86_400_000,
          now: NOW.getTime(),
        });
        yield* insertMcpTokenSteps(tx, {
          tokenHash: createHash("sha256").update(token).digest("hex"),
          grantId,
          kind: "access",
          expiresAt: NOW.getTime() + 600_000,
          now: NOW.getTime(),
        });
      }),
    );
    const endpoint = createMcpEndpoint({
      signInPath: "/auth/github",
      store: db,
      origin: () => ORIGIN,
      reader: reader(),
      files,
      registrationKey: randomBytes(32),
      now: () => NOW.getTime(),
    });
    const client = new Client({ name: "paws-test", version: "0.0.1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${ORIGIN}${MCP_PATH}`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: async (input, init) =>
          (await endpoint.handle(new Request(input.toString(), init), { ip: "203.0.113.9" })) ??
          new Response("Not found", { status: 404 }),
      }),
    );
    return {
      client,
      async close() {
        await client.close();
        await endpoint.close();
      },
    };
  }

  test("an admin's connection limited to one repository can't read work outside it", async () => {
    const { client, close } = await endpointClient(ROOT, [REPO]);
    try {
      const listed = (await client.callTool({
        name: "list_attachments",
        arguments: { work_id: HIDDEN },
      })) as Call;
      const read = (await client.callTool({
        name: "get_attachment",
        arguments: { id: ids[`${HIDDEN}/hidden.md`]! },
      })) as Call;
      expect(errorText(listed)).toBe(errorText(read));
      const own = (await client.callTool({
        name: "list_attachments",
        arguments: { work_id: EXAMPLES.queued.id },
      })) as Call;
      expect(own.isError).toBeFalsy();
    } finally {
      await close();
    }
  });

  test("both tools count against the connection's read rate limit", async () => {
    const { client, close } = await endpointClient(BEA, [REPO]);
    let served = 0;
    let refused: unknown = null;
    try {
      for (let index = 0; index < 130 && refused === null; index++) {
        try {
          await client.callTool(
            index % 2 === 0
              ? { name: "list_attachments", arguments: { work_id: EXAMPLES.queued.id } }
              : { name: "get_attachment", arguments: { id: ids[`${OWN}/shot.png`]! } },
          );
          served += 1;
        } catch (error) {
          refused = error;
        }
      }
    } finally {
      await close();
    }
    expect(refused).not.toBeNull();
    expect(served).toBeLessThanOrEqual(120);
    expect(String(refused)).toContain("rate_limited");
  });
});
