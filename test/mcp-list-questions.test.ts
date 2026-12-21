import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  bindWorkItemRepository,
  insertQueuedItem,
  putWorkspaceUser,
  syncWorkspaceMember,
  type Db,
} from "../src/db";
import {
  createLiveRuntimeReader,
  createRuntimeMcpHandler,
  fakeRuntimeReader,
  ListQuestionsOutput,
  MCP_PATH,
  RUNTIME_LIMITS,
  repositoryOf,
  runtimeAuthInfo,
  type QuestionFacts,
  type RuntimeReader,
  type RuntimeReadScope,
} from "../src/mcp";
import { ALL_ITEMS, NOW, REPO } from "./mcp-runtime-fixtures";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

const scope = (repositories: string[]): RuntimeReadScope => ({
  workspaceId: "ws",
  userId: "member",
  grantId: "grant-1",
  clientId: "mcp-client",
  repositories,
  sessions: null,
});

async function connect(reader: RuntimeReader, within: RuntimeReadScope) {
  const handler = createRuntimeMcpHandler({ reader, now: () => NOW });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      handler.fetch(request, {
        authInfo: runtimeAuthInfo(within, new Date(NOW.getTime() + 3_600_000)),
      }),
  });
  const client = new Client({ name: "paws-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(MCP_PATH, `http://127.0.0.1:${server.port}`)),
  );
  closes.push(async () => {
    await client.close();
    await handler.close();
    await server.stop(true);
  });
  return async (args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: "list_questions", arguments: args });
    if (result.isError)
      return { error: JSON.parse((result.content as { text: string }[])[0]!.text) };
    return ListQuestionsOutput.parse(result.structuredContent);
  };
}

const token = () => randomBytes(32).toString("base64url");

async function workspace(): Promise<{ db: Db; access: string; refresh: string }> {
  const { db, close } = await tempStore();
  closes.push(close);
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Acme", createdAt: 0 }),
    (q) =>
      q.orm.insert(q.t.repositoryCatalog).values(
        ["app", "secret"].map((repo) => ({
          repository: `acme/${repo}`,
          owner: "acme",
          repo,
          remoteUrl: `https://github.com/acme/${repo}.git`,
          defaultBranch: "main",
          refreshedAt: 0,
        })),
      ),
  );
  await putWorkspaceUser(db, { id: "member", linearUserId: "member", name: "m", email: "m@a.t" });
  await syncWorkspaceMember(db, {
    workspaceId: "ws",
    userId: "member",
    role: "member",
    active: true,
    teamIds: ["team-a"],
    now: 0,
  });
  const items = [
    ["PAS-1", "app", "open", null],
    ["PAS-2", "secret", "open", null],
    ["PAS-3", "app", "answered", null],
    ["PAS-4", "app", "open", 5],
  ] as const;
  await seed(db, (q) =>
    q.orm.insert(q.t.linearSession).values(
      items.map(([id]) => ({
        sessionId: `s-${id}`,
        organizationId: "org",
        oauthClientId: "fixture",
        appUserId: "app",
        teamId: "team-a",
        installationObservedAt: 1,
        createdAt: 0,
      })),
    ),
  );
  const access = token();
  const refresh = token();
  for (const [index, [id, repo, status, cancelledAt]] of items.entries()) {
    await insertQueuedItem(db, { id, title: id, sessionKey: `s-${id}`, now: 1_000 + index });
    await bindWorkItemRepository(db, id, {
      owner: "acme",
      repo,
      remoteUrl: `https://github.com/acme/${repo}.git`,
    });
    const body = `Which way, ${id}?\nkeys ${access} and ${refresh} ${"x".repeat(900)}`;
    await seed(db, (q) =>
      q.orm.insert(q.t.question).values({
        id: `q-${id}`,
        itemId: id,
        sessionId: `s-${id}`,
        body,
        options: ["Left", `Right ${access}`],
        status,
        cancelledAt,
        createdAt: 2_000 + index,
      }),
    );
  }
  return { db, access, refresh };
}

const snapshot = (db: Db) =>
  db.run(function* (q) {
    return {
      questions: yield* q.all(q.orm.select().from(q.t.question)),
      jobs: yield* q.all(q.orm.select().from(q.t.job)),
    };
  });

test("lists open questions on visible work, redacted and capped, and changes nothing", async () => {
  const { db, access, refresh } = await workspace();
  const reader = createLiveRuntimeReader({
    store: db,
    linearClientId: () => "fixture",
    now: () => NOW,
    env: {},
  });
  const before = await snapshot(db);
  const call = await connect(reader, scope(["acme/app"]));

  const listed = await call();
  if ("error" in listed) throw new Error("list failed");
  expect(listed.questions.map((question) => question.id)).toEqual(["q-PAS-1"]);
  const [question] = listed.questions;
  expect(question).toMatchObject({
    work_id: "PAS-1",
    untrusted_title: "Which way, PAS-1?",
    urgency: "blocking",
    url: "/dashboard/issues/PAS-1",
  });
  expect(question!.untrusted_body).not.toContain(access);
  expect(question!.untrusted_body).not.toContain(refresh);
  expect(question!.untrusted_body).toContain("keys [redacted] and [redacted]");
  expect(question!.untrusted_body.length).toBeLessThanOrEqual(RUNTIME_LIMITS.maxTextChars);
  expect(question!.untrusted_options).toEqual(["Left", "Right [redacted]"]);
  expect(question).not.toHaveProperty("kind");
  expect(question).not.toHaveProperty("answerable");

  expect(await call({ work_id: "PAS-1" })).toMatchObject({ questions: [{ id: "q-PAS-1" }] });
  const hidden = await call({ work_id: "PAS-2" });
  const unknown = await call({ work_id: "PAS-404" });
  expect(hidden).toEqual({ error: expect.objectContaining({ code: "not_found" }) });
  expect(hidden).toEqual(unknown);

  const wider = await connect(reader, scope(["acme/app", "acme/secret"]));
  expect(await wider()).toMatchObject({ questions: [{ id: "q-PAS-1" }, { id: "q-PAS-2" }] });
  expect(await (await connect(reader, scope(["acme/secret"])))({ work_id: "PAS-1" })).toEqual(
    unknown,
  );

  expect(await snapshot(db)).toEqual(before);
});

test("with 51 open questions the first page holds the 50 oldest, oldest first", async () => {
  const questions: QuestionFacts[] = Array.from({ length: 51 }, (_, index) => ({
    id: `q-${String(index).padStart(2, "0")}`,
    itemId: "PAS-1",
    title: "Pick one",
    body: "Body",
    options: [],
    urgency: "blocking",
    askedAt: new Date(NOW.getTime() - (51 - index) * 60_000).toISOString(),
  }));
  const reader = fakeRuntimeReader({
    items: ALL_ITEMS,
    questions: [...questions].reverse(),
    now: () => NOW,
    repositoryOf,
  });
  const call = await connect(reader, scope([REPO]));
  const first = await call();
  if ("error" in first) throw new Error("list failed");
  expect(first.questions.map((question) => question.id)).toEqual(
    questions.slice(0, 50).map((question) => question.id),
  );
  expect(first.nextCursor).not.toBeNull();
  const second = await call({ cursor: first.nextCursor });
  expect(second).toMatchObject({ questions: [{ id: "q-50" }], nextCursor: null });
  expect(await (await connect(reader, scope(["acme/other"])))()).toMatchObject({ questions: [] });
});
