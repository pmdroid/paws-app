import { sessionVisibility } from "../src/session-search";
import { issueWorkspaceSession } from "../src/workspace";
import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  bindWorkItemRepository,
  transcriptReadySteps,
  setSessionHiddenSteps,
  type Db,
} from "../src/db";
import { indexSessions, refreshSessions, sessionSearchState } from "../src/session-search";
import { parseRepositoryConfig } from "../src/repository-config";
import { SESSION_RULES_VERSION } from "../src/runner-transcripts";
import {
  insertWorkItemSteps,
  insertWorkStartSteps,
  saveChangedPaths,
  withoutForeignKeys,
} from "./pglite-fixtures";
import { tempStore, pgliteServer } from "./pglite";

const scope = { itemId: "a", workspaceId: "ws", repository: "acme/app" };

async function fixture(db: Db, itemId = "a", repo = "app") {
  await withoutForeignKeys(db);
  await db.transaction(function* (q) {
    yield* insertWorkItemSteps(q, itemId);
    yield* insertWorkStartSteps(q, itemId, { workspaceId: "ws", userId: "owner" });
    for (const generation of [1, 2]) {
      const commandId = itemId + generation;
      yield* q.exec(
        q.orm.insert(q.t.runnerExecutionUsage).values({
          commandId,
          itemId,
          runId: itemId,
          runnerId: "r",
          ownerUserId: "owner",
          role: "implementer",
          purpose: "work",
          startedAt: generation,
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.runnerTranscript).values({
          commandId,
          runId: itemId,
          generation,
          executionId: "test",
          workspaceId: "ws",
          uri: "fake",
        }),
      );
    }
  });
  await bindWorkItemRepository(db, itemId, {
    owner: "Acme",
    repo,
    remoteUrl: "https://example.com/acme/" + repo,
  });
}
function options(store: Db) {
  return {
    store,
    secretsDir: "unused",
    env: {},
    readConfig: async () => ({ missing: true, error: "missing" }),
    download: async (runId: string, generation: number) =>
      Buffer.from(
        JSON.stringify({
          t: new Date(42).toISOString(),
          event: {
            type: "session_update",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Response " + runId + generation },
            },
          },
        }),
      ),
    log: () => {},
  };
}
const passages = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.sessionPassage).orderBy(q.t.sessionPassage.seq)));
const states = (db: Db) =>
  db.run((q) => q.all(q.orm.select().from(q.t.sessionIndex).orderBy(q.t.sessionIndex.itemId)));
const finish = (db: Db, id = "a") =>
  db.transaction((q) => transcriptReadySteps(q, id + "2", Date.now()));

test("a missing file enables search, broken policy suspends it, and false disables it", () => {
  expect(sessionSearchState(undefined)).toBe("on");
  expect(sessionSearchState(parseRepositoryConfig("version: 1"))).toBe("on");
  expect(sessionSearchState(parseRepositoryConfig("version: 1\nsession_search: false"))).toBe(
    "off",
  );
  expect(sessionSearchState(parseRepositoryConfig("session_search: ["))).toBe("unknown");
});

test("backfill reads the newest generation, retries on new revisions, and preserves hidden choices", async () => {
  const { db, close } = await tempStore();
  try {
    await fixture(db);
    await fixture(db, "b", "Other");
    const job = options(db);
    const broken = { ...job, readConfig: async () => ({ error: "broken" }) };
    await refreshSessions(broken);
    expect(await states(db)).toHaveLength(0);
    await refreshSessions(job);
    await indexSessions({
      ...job,
      download: async (id, generation) => {
        if (id === "a") await finish(db);
        return job.download(id, generation);
      },
    });
    expect((await states(db)).map((i) => i.state)).toEqual(["waiting", "done"]);
    await saveChangedPaths(db, { itemId: "a", head: "new", recordedAt: 60, paths: ["src/foo.ts"] });
    await indexSessions(job);
    expect((await passages(db)).map((p) => p.body).sort()).toEqual([
      "Response a2",
      "Response b2",
      "src/foo.ts",
    ]);
    await refreshSessions(broken);
    expect(await passages(db)).toHaveLength(3);
    await db.transaction((q) => setSessionHiddenSteps(q, scope, true, "owner", 1));
    await finish(db);
    await refreshSessions(job);
    await indexSessions(job);
    expect((await states(db))[0]?.state).toBe("hidden");
    expect((await passages(db)).map((p) => p.itemId)).toEqual(["b"]);
    await db.transaction((q) => setSessionHiddenSteps(q, scope, false, "owner", 2));
    await indexSessions(job);
    expect(await passages(db)).toHaveLength(3);
    await db.run((q) =>
      q.exec(
        q.orm
          .update(q.t.sessionIndex)
          .set({ rulesVersion: 0 })
          .where(eq(q.t.sessionIndex.itemId, "a")),
      ),
    );
    await refreshSessions(job);
    expect((await states(db))[0]?.state).toBe("waiting");
    await indexSessions(job);
    expect((await states(db))[0]?.rulesVersion).toBe(SESSION_RULES_VERSION);
    const off = {
      ...job,
      readConfig: async (name: string) => ({ session_search: name !== "acme/app" }),
    };
    await refreshSessions(off);
    await finish(db);
    await indexSessions(off);
    expect((await states(db)).map((i) => i.itemId)).toEqual(["b"]);
    expect((await passages(db)).map((p) => p.itemId)).toEqual(["b"]);
  } finally {
    await close();
  }
}, 60000);

test("unreadable work fails without leaking text, later work continues and a new finish retries it", async () => {
  const { db, close } = await tempStore();
  try {
    for (const id of ["a", "b"]) {
      await fixture(db, id);
      await finish(db, id);
    }
    const job = options(db);
    const logs: string[] = [];
    let reads = 0;
    await indexSessions({
      ...job,
      readConfig: async () => {
        reads++;
        return {};
      },
      log: (line) => logs.push(line),
      download: async (id, generation) => {
        if (id === "b") throw new Error("secret transcript text");
        return job.download(id, generation);
      },
    });
    expect(reads).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs.join("")).not.toContain("secret transcript text");
    expect((await states(db)).map((i) => i.state)).toEqual(["done", "failed"]);
    await finish(db, "b");
    await indexSessions(job);
    expect(await passages(db)).toHaveLength(2);
  } finally {
    await close();
  }
}, 60000);

test("two Bun processes sharing one database cannot publish a stale or duplicate batch", async () => {
  const server = await pgliteServer({});
  try {
    const db = server.store;
    await fixture(db);
    await finish(db);
    const job = options(db);
    let worker = false;
    await indexSessions({
      ...job,
      download: async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
 import {openPostgres,postgresDb} from "./src/db";
 import {indexSessions} from "./src/session-search";
 const pg=openPostgres(process.env.TEST_PG);
 try{await indexSessions({store:postgresDb(pg),secretsDir:"unused",env:{},readConfig:async()=>({}),log:console.error,download:async()=>Buffer.from(JSON.stringify({t:new Date(42).toISOString(),event:{type:"session_update",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"second process"}}}}))});}
 finally{await pg.$client.close()}
 `,
          ],
          { env: { ...process.env, TEST_PG: server.url }, stderr: "inherit" },
        );
        worker = (await child.exited) === 0;
        return job.download("stale", 1);
      },
    });
    expect(worker).toBe(true);
    expect((await passages(db)).map((p) => p.body)).toEqual(["second process"]);
  } finally {
    await server.close();
  }
}, 60000);

test("visibility is limited to the starter and admins with a valid same-origin session", async () => {
  const { db, close } = await tempStore();
  try {
    await fixture(db);
    await db.run(function* (q) {
      yield* q.exec(q.orm.insert(q.t.workspace).values({ id: "ws", name: "Acme", createdAt: 0 }));
      for (const id of ["owner", "other", "admin"]) {
        yield* q.exec(
          q.orm
            .insert(q.t.workspaceUser)
            .values({ id, linearUserId: id, name: id, email: id + "@example.com" }),
        );
        yield* q.exec(
          q.orm.insert(q.t.workspaceMember).values({
            workspaceId: "ws",
            userId: id,
            active: 1,
            checkedAt: 0,
            role: id === "admin" ? "admin" : "member",
            source: "manual",
          }),
        );
      }
    });
    const origin = "https://example.com";
    async function post(userId: string, hidden: boolean, sessionIds = ["item:a"], from = origin) {
      const principal = { workspaceId: "ws", userId };
      const { session } = await issueWorkspaceSession(db, { ...principal, now: 1 });
      const request = new Request(origin + "/api/issues/session-search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: from,
          "x-paws-csrf": session.csrfToken,
        },
        body: JSON.stringify({ itemId: "a", hidden }),
      });
      return (await sessionVisibility(db, request, { principal, origin, sessionIds, session }))
        .status;
    }
    expect(await post("other", true)).toBe(403);
    expect(await post("owner", true, [])).toBe(404);
    expect(await post("owner", true, ["item:a"], "https://different.example")).toBe(403);
    expect(await post("owner", true)).toBe(200);
    expect((await states(db))[0]?.state).toBe("hidden");
    expect(await post("admin", false)).toBe(200);
    expect((await states(db))[0]?.state).toBe("waiting");
  } finally {
    await close();
  }
}, 60000);
