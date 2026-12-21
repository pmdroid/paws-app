import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import {
  createMcpGrantSteps,
  insertMcpTokenSteps,
  putWorkspaceUser,
  revokeMcpGrantSteps,
  syncWorkspaceMember,
  upsertMcpClientSteps,
  workItemFilesSteps,
  type Db,
} from "../src/db";
import {
  createLiveAttachmentStore,
  decideMcpFileWrite,
  FILE_WRITE_TOOL_NAMES,
  fakeRuntimeReader,
  MCP_PATH,
  repositoryOf,
} from "../src/mcp";
import { authorizeMcpGrant, createMcpEndpoint, mcpConnectionLive } from "../src/mcp-oauth";
import { addWorkItemFile, agentWorkFiles } from "../src/work-files";
import { NOW, OTHER_REPO, REPO } from "./mcp-runtime-fixtures";
import { tempStore } from "./pglite";
import { insertWorkItem } from "./pglite-fixtures";

const ORIGIN = "https://paws.example";
const WORKSPACE = "ws";
const TEAM = "team-a";
const ADA = "user-ada";
const BEA = "user-bea";
const PRE_REPO = "acme/preapproved";
const AT = NOW.getTime();

const OWN = "01JOWN00000000000000000000";
const PROPOSED = "01JPROPOSED000000000000000";
const TAKEN = "01JTAKEN000000000000000000";
const OTHERS = "01JOTHERS00000000000000000";
const HIDDEN = "01JHIDDEN00000000000000000";
const PRE = "01JPRE00000000000000000000";
const FULL = "01JFULL0000000000000000000";

const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64");
const MARKDOWN = "# Spec\n\nCount from one.\n";

let db: Db;
let closeDb: () => Promise<void>;
let root: string;
const storage = () => ({ root, objects: () => null, secrets: async () => false });
const tokens: Record<string, string> = {};

function token(): string {
  const head = `pawsat_${randomBytes(32).toString("base64url")}`;
  return `${head}${createHash("sha256").update(head).digest().subarray(0, 4).toString("base64url")}`;
}

async function grant(
  id: string,
  scopes: string[],
  repositories: string[] | null,
  startRepositories: string[],
) {
  tokens[id] = token();
  await db.run((q) =>
    q.transaction(function* (tx) {
      yield* createMcpGrantSteps(tx, {
        id,
        workspaceId: WORKSPACE,
        userId: ADA,
        clientId: "https://client.example/meta.json",
        label: id,
        scopes,
        repositories,
        startRepositories,
        expiresAt: AT + 86_400_000,
        now: AT,
      });
      yield* insertMcpTokenSteps(tx, {
        tokenHash: createHash("sha256").update(tokens[id]!).digest("hex"),
        grantId: id,
        kind: "access",
        expiresAt: AT + 600_000,
        now: AT,
      });
    }),
  );
}

const WRITE = ["paws:runtime:read", "paws:work:write"];

beforeAll(async () => {
  ({ db, close: closeDb } = await tempStore());
  root = await mkdtemp(join(tmpdir(), "paws-mcp-file-writes-"));
  await db.run(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: WORKSPACE, linearOrganizationId: "org-ws", name: "Acme", createdAt: 0 }),
    );
    yield* q.exec(
      q.orm.insert(q.t.workspaceRepository).values(
        [REPO, OTHER_REPO, PRE_REPO].map((repository) => ({
          workspaceId: WORKSPACE,
          repository,
          teamId: TEAM,
        })),
      ),
    );
    yield* upsertMcpClientSteps(q, {
      workspaceId: WORKSPACE,
      clientId: "https://client.example/meta.json",
      kind: "cimd",
      name: "Probe",
      redirectUris: ["https://client.example/cb"],
      createdAt: AT,
      metadataFetchedAt: AT,
    });
  });
  for (const id of [ADA, BEA]) {
    await putWorkspaceUser(db, { id, linearUserId: `l-${id}`, name: id, email: `${id}@x.test` });
    await syncWorkspaceMember(db, {
      workspaceId: WORKSPACE,
      userId: id,
      role: "member",
      active: true,
      teamIds: [TEAM],
      now: AT,
    });
  }
  const work = async (
    itemId: string,
    repository: string,
    proposedBy: string,
    startedBy: string | null,
  ) => {
    await insertWorkItem(db, itemId);
    await db.run(function* (q) {
      yield* q.exec(
        q.orm
          .update(q.t.workItem)
          .set({ state: startedBy === null ? "proposed" : "running" })
          .where(eq(q.t.workItem.id, itemId)),
      );
      yield* q.exec(
        q.orm.insert(q.t.workStart).values({
          itemId,
          workspaceId: WORKSPACE,
          idempotencyKey: `key-${itemId}`,
          mode: "code",
          repository,
          proposedBy,
          proposedAt: 1,
          startedBy,
          startedAt: startedBy === null ? null : 2,
        }),
      );
    });
  };
  await work(OWN, REPO, ADA, ADA);
  await work(PROPOSED, REPO, ADA, null);
  await work(TAKEN, REPO, ADA, BEA);
  await work(OTHERS, REPO, BEA, BEA);
  await work(HIDDEN, OTHER_REPO, ADA, ADA);
  await work(PRE, PRE_REPO, ADA, ADA);
  await work(FULL, REPO, ADA, null);
  await grant("g-ada", WRITE, [REPO], []);
  await grant("g-ada-2", WRITE, null, [PRE_REPO]);
  await grant("g-read", ["paws:runtime:read"], null, []);
  await grant("g-live", WRITE, [REPO], []);
});

afterAll(async () => {
  await closeDb();
  await rm(root, { recursive: true, force: true });
});

function endpoint() {
  return createMcpEndpoint({
    store: db,
    origin: () => ORIGIN,
    reader: fakeRuntimeReader({ items: [], now: () => NOW, repositoryOf }),
    files: createLiveAttachmentStore({ store: db, storage: storage() }),
    registrationKey: randomBytes(32),
    now: () => AT,
  });
}

type Call = { isError?: boolean; structuredContent?: Record<string, unknown>; content: unknown };

async function call(grantId: string, name: string, args: Record<string, unknown>) {
  const served = endpoint();
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${ORIGIN}${MCP_PATH}`), {
      requestInit: { headers: { authorization: `Bearer ${tokens[grantId]}` } },
      fetch: async (input, init) =>
        (await served.handle(new Request(input.toString(), init), { ip: "203.0.113.9" })) ??
        new Response("Not found", { status: 404 }),
    }),
  );
  try {
    return (await client.callTool({ name, arguments: args })) as Call;
  } finally {
    await client.close();
    await served.close();
  }
}

let keys = 0;
const add = (grantId: string, workId: string, name: string, content: string) =>
  call(grantId, "add_attachment", {
    work_id: workId,
    name,
    content_base64: content,
    idempotencyKey: `k-${keys++}`,
  });

const errorOf = (result: Call) => {
  expect(result.isError).toBe(true);
  const text = (result.content as { text: string }[])[0]!.text;
  return JSON.parse(text) as { code: string; message: string };
};

const inputs = (itemId: string) => db.run((q) => workItemFilesSteps(q, itemId, "input"));

describe("add_attachment", () => {
  test("a markdown file on the member's proposed work is stored at once from MCP", async () => {
    const result = await add("g-ada", PROPOSED, "spec.md", b64(MARKDOWN));
    expect(result.isError).toBeFalsy();
    const output = result.structuredContent!;
    expect(output).toMatchObject({
      status: "applied",
      untrusted_name: "spec.md",
      media_type: "text/markdown",
      size_bytes: MARKDOWN.length,
      url: `${ORIGIN}/dashboard/issues/${PROPOSED}`,
    });
    const [file] = await inputs(PROPOSED);
    expect(file).toMatchObject({
      id: output.id,
      source: "mcp",
      grantId: "g-ada",
      addedBy: ADA,
      mediaType: "text/markdown",
    });
  });

  test("a ZIP named notes.md is refused with the store's type message, without its name", async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
    const error = errorOf(await add("g-ada", PROPOSED, "notes.md", b64(zip)));
    expect(error.code).toBe("refused");
    expect(error.message).toContain("It takes Pictures");
    expect(error.message).not.toContain("notes.md");
  });

  test("more than 1 MiB decoded, and base64 that is not canonical, are refused", async () => {
    const large = errorOf(
      await add("g-ada", PROPOSED, "big.txt", b64(new Uint8Array(1_048_577).fill(97))),
    );
    expect(large).toMatchObject({ code: "too_large" });
    expect(large.message).toContain("work item page");
    const encoded = b64(MARKDOWN);
    for (const content of [`${encoded}\n`, `${encoded.slice(0, -4)}*AAA`, "QR=="])
      expect(errorOf(await add("g-ada", PROPOSED, "x.md", content)).code).toBe("refused");
    expect(await inputs(PROPOSED)).toHaveLength(1);
  });

  test("another member's work, work outside the repositories and unknown work look the same", async () => {
    const answers = [];
    for (const workId of [OTHERS, HIDDEN, "PAWS-404", TAKEN])
      answers.push(errorOf(await add("g-ada", workId, "a.md", b64(MARKDOWN))));
    for (const answer of answers) expect(answer).toEqual(answers[0]!);
    expect(answers[0]!.code).toBe("not_found");
    expect(await inputs(TAKEN)).toEqual([]);
  });

  test("a file on started work waits for a person's approval, unless the repository was approved in advance", async () => {
    const asked = await add("g-ada", OWN, "log.txt", b64("boom\n"));
    expect(asked.structuredContent).toMatchObject({ status: "requested", id: null });
    expect(await inputs(OWN)).toEqual([]);
    const decided = await decideMcpFileWrite(db, storage(), {
      workspaceId: WORKSPACE,
      deciderId: ADA,
      requestId: asked.structuredContent!.request_id as string,
      decision: "approve",
      authorize: (grantId) => authorizeMcpGrant(db, grantId, AT),
      now: AT,
    });
    expect(decided).toMatchObject({
      ok: true,
      request: { status: "applied", contentBase64: null },
    });
    expect(await inputs(OWN)).toEqual([
      expect.objectContaining({ source: "mcp", grantId: "g-ada" }),
    ]);

    const ahead = await add("g-ada-2", PRE, "log.txt", b64("boom\n"));
    expect(ahead.structuredContent).toMatchObject({ status: "queued" });
    expect(await inputs(PRE)).toHaveLength(1);
  });

  test("at the store's file limit the next file is refused with the store's message", async () => {
    for (let index = 0; index < 10; index++) {
      const stored = await addWorkItemFile(db, storage(), {
        itemId: FULL,
        direction: "input",
        source: "person",
        filename: `n${index}.md`,
        bytes: new TextEncoder().encode(`${index}`),
        addedBy: ADA,
      });
      expect(stored.ok).toBe(true);
    }
    const error = errorOf(await add("g-ada", FULL, "eleven.md", b64("11")));
    expect(error).toEqual({
      code: "refused",
      message: "A work item takes at most 10 attached files.",
    });
  });

  test("two calls with the same idempotency key act once", async () => {
    const args = {
      work_id: PROPOSED,
      name: "again.md",
      content_base64: b64("# Again\n"),
      idempotencyKey: "same",
    };
    const first = await call("g-ada", "add_attachment", args);
    const second = await call("g-ada", "add_attachment", args);
    expect(second.structuredContent).toEqual(first.structuredContent!);
    expect((await inputs(PROPOSED)).filter((file) => file.filename === "again.md")).toHaveLength(1);
  });

  test("a read-only connection has no file tools", async () => {
    const error = await call("g-read", "add_attachment", {
      work_id: PROPOSED,
      name: "x.md",
      content_base64: b64("x"),
      idempotencyKey: "ro",
    }).catch((caught: unknown) => caught);
    expect(String(error)).toContain("add_attachment not found");
    expect(FILE_WRITE_TOOL_NAMES).toContain("add_attachment");
  });
});

describe("body limits", () => {
  async function post(grantId: string, size: number) {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled = true;
          controller.enqueue(new Uint8Array(size).fill(32));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const served = endpoint();
    try {
      const response = await served.handle(
        new Request(`${ORIGIN}${MCP_PATH}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens[grantId]}`,
            "content-type": "application/json",
            "content-length": String(size),
          },
          body,
        }),
        { ip: "203.0.113.9" },
      );
      return { status: response?.status, pulled };
    } finally {
      await served.close();
    }
  }

  test("a body above 1,572,864 bytes is refused unread, and a read-only connection keeps the small limit", async () => {
    expect(await post("g-ada", 1_572_865)).toEqual({ status: 413, pulled: false });
    expect(await post("g-read", 100 * 1024)).toEqual({ status: 413, pulled: false });
  });
});

describe("delivery and delete", () => {
  test("delete_attachment removes the connection's own upload, and nothing else", async () => {
    const own = await add("g-ada", PROPOSED, "drop.md", b64("# Drop\n"));
    const other = await add("g-ada-2", PROPOSED, "keep.md", b64("# Keep\n"));
    const person = await addWorkItemFile(db, storage(), {
      itemId: PROPOSED,
      direction: "input",
      source: "person",
      filename: "person.md",
      bytes: new TextEncoder().encode("# Person\n"),
      addedBy: ADA,
    });
    if (!person.ok) throw new Error("not stored");
    const remove = (id: string) =>
      call("g-ada", "delete_attachment", { id, idempotencyKey: `d-${keys++}` });
    const missing = errorOf(await remove(person.file.id));
    expect(errorOf(await remove(other.structuredContent!.id as string))).toEqual(missing);
    expect(missing.code).toBe("not_found");
    const removed = await remove(own.structuredContent!.id as string);
    expect(removed.structuredContent).toMatchObject({ status: "applied" });
    const names = (await inputs(PROPOSED)).map((file) => file.filename);
    expect(names).not.toContain("drop.md");
    expect(names).toEqual(expect.arrayContaining(["keep.md", "person.md"]));
  });

  test("a file reaches the agent while its connection is live, and not after it is revoked", async () => {
    const live = await add("g-live", PROPOSED, "live.md", b64("# Live\n"));
    const id = live.structuredContent!.id;
    const delivered = () =>
      agentWorkFiles(db, PROPOSED, {
        mayAdd: async () => true,
        mcpLive: mcpConnectionLive(db, () => AT),
      });
    expect((await delivered()).map((file) => file.id)).toContain(id as string);
    expect(
      (await agentWorkFiles(db, PROPOSED, { mayAdd: async () => true })).map((f) => f.id),
    ).not.toContain(id as string);
    await db.run((q) =>
      revokeMcpGrantSteps(q, {
        workspaceId: WORKSPACE,
        userId: ADA,
        grantId: "g-live",
        now: AT,
        reason: "member",
      }),
    );
    expect((await delivered()).map((file) => file.id)).not.toContain(id as string);
  });

  test("no audit row holds a token or file content", async () => {
    const audit = await db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
    const written = JSON.stringify(audit);
    expect(audit.some((row) => row.action.startsWith("mcp.attachment."))).toBe(true);
    for (const secret of [...Object.values(tokens), MARKDOWN, b64(MARKDOWN), "boom"])
      expect(written).not.toContain(secret);
  });
});
