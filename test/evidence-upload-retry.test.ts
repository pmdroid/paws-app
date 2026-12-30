import { afterEach, expect, test } from "bun:test";
import {
  addEvidenceUploadsSteps,
  finishEvidenceUploadSteps,
  insertQueuedItem,
  insertRun,
  listEvidenceUploadsSteps,
  listJobs,
  putWorkspaceUser,
  saveEvidence,
  startEvidenceUploadSteps,
  syncWorkspaceMember,
} from "../src/db";
import { handleEvidenceUploadRetry } from "../src/evidence";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0)) await close();
});

async function harness(active = true) {
  const { db, close } = await tempStore();
  closes.push(close);
  await seed(db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: "ws-1", name: "Workspace", createdAt: 1 }),
  );
  const userId = await putWorkspaceUser(db, {
    id: "user-ada",
    linearUserId: "ada",
    name: "Ada",
    email: "ada@example.invalid",
  });
  const member = { workspaceId: "ws-1", userId, role: "member", teamIds: [], now: 1 } as const;
  await syncWorkspaceMember(db, { ...member, active });
  const { sessionId } = await insertQueuedItem(db, { id: "item", sessionKey: "ses_1" });
  const { id: runId } = await insertRun(db, { itemId: "item", now: 1, agent: "claude" });
  const file = { id: "ev-1", sha256: "f".repeat(64) };
  await saveEvidence(db, {
    ...file,
    itemId: "item",
    runId,
    checkId: "proof",
    attempt: 1,
    mediaType: "image/png",
    sizeBytes: 1,
    displayName: "Settings",
    headCommit: "a".repeat(40),
    createdAt: 1,
  });
  await db.transaction((q) =>
    addEvidenceUploadsSteps(q, {
      itemId: "item",
      destination: "acme/widgets",
      pullRequest: 1,
      files: [file],
      now: 1,
    }),
  );
  const upload = async () => (await db.run((q) => listEvidenceUploadsSteps(q, ["item"])))[0]!;
  const { id } = await upload();
  const settle = (state: "failed" | "uncertain") =>
    db.transaction(function* (q) {
      yield* startEvidenceUploadSteps(q, { uploadId: id, attempt: 1 }, 2);
      yield* finishEvidenceUploadSteps(q, { uploadId: id, attempt: 1 }, { state, error: "No" }, 3);
    });
  const retry = (
    input: { method?: string; body?: unknown; signedIn?: boolean; sessionIds?: string[] } = {},
  ) => {
    const { method = "POST", signedIn = true } = input;
    return handleEvidenceUploadRetry(
      new Request("https://paws.example/api/evidence-uploads/retry", {
        method,
        ...(method === "POST"
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(input.body ?? { uploadId: id }),
            }
          : {}),
      }),
      {
        store: db,
        principal: signedIn ? { workspaceId: "ws-1", userId } : undefined,
        sessionIds: input.sessionIds ?? [sessionId],
        now: () => 4,
      },
    );
  };
  return { db, upload, settle, retry };
}

test("a failed upload waits again with a new job, once", async () => {
  const f = await harness();
  await f.settle("failed");
  const response = await f.retry();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ saved: true });
  expect(await f.upload()).toMatchObject({ state: "waiting", error: null, attempts: 1 });
  expect((await listJobs(f.db)).map(({ payload }) => payload)).toContainEqual(
    expect.objectContaining({ attempt: 2 }),
  );
  expect((await f.retry()).status).toBe(409);
});

test("an uncertain upload is never sent again", async () => {
  const f = await harness();
  await f.settle("uncertain");
  expect((await f.retry()).status).toBe(409);
  expect(await f.upload()).toMatchObject({ state: "uncertain" });
  expect(await listJobs(f.db)).toHaveLength(1);
});

test("only an active member who can see the work can try an upload again", async () => {
  const f = await harness();
  await f.settle("failed");
  expect((await f.retry({ signedIn: false })).status).toBe(401);
  expect((await f.retry({ sessionIds: ["another-session"] })).status).toBe(404);
  expect((await f.retry({ body: { uploadId: "missing" } })).status).toBe(404);
  expect((await f.retry({ body: {} })).status).toBe(400);
  expect((await f.retry({ method: "GET" })).status).toBe(405);
  expect(await f.upload()).toMatchObject({ state: "failed" });

  const inactive = await harness(false);
  await inactive.settle("failed");
  expect((await inactive.retry()).status).toBe(403);
  expect(await inactive.upload()).toMatchObject({ state: "failed" });
});
