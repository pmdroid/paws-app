import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getWorkItem,
  getWorkItemSteps,
  listWorkItems,
  nativeItemVisibilityKey,
  openLocalWorkspace,
  saveCheckpoint,
  saveItemDependenciesSteps,
  type Db,
  type WorkspaceSession,
} from "../src/db";
import { itemReadiness } from "../src/intake";
import { setJournalSink } from "../src/journal";
import {
  createLocalRepositories,
  handleLocalChangeRequest,
  LOCAL_CHANGE_PATH,
} from "../src/local-repositories";
import { handleSessionMessage } from "../src/session-controls";
import { saveAndStartWork } from "../src/work-start";
import type { WorkspacePrincipal } from "../src/workspace";
import { gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";

const actor = { workspaceId: "01JZREVIEWS00000000000000W", userId: "01JZREVIEWS00000000000000U" };
const session = { csrfToken: "csrf-token-0123456789" } as WorkspaceSession;
const owner = { ...actor, role: "admin", authenticatedAt: 1, teamIds: [] } as WorkspacePrincipal;

let root = "";
let store: Db;
let close: () => Promise<void>;
let folders: ReturnType<typeof createLocalRepositories>;
let printed: string[] = [];
let restore: () => unknown;
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "paws-review-request-")));
  ({ db: store, close } = await tempStore());
  await openLocalWorkspace(store, { ...actor, now: 1 });
  folders = createLocalRepositories({
    store,
    root: join(root, "copies"),
    vmProviders: async () => ["host"],
  });
  restore = setJournalSink((line) => printed.push(line));
});
afterEach(() => {
  expect(JSON.stringify(printed)).not.toContain(root);
  printed = [];
});
afterAll(async () => {
  restore();
  await close();
  rmSync(root, { recursive: true, force: true });
});

let made = 0;

const pass = (id: string, baseSha: string, headSha: string) =>
  saveCheckpoint(store, id, { phase: "verifying", baseSha, wipCommit: headSha }).then(() =>
    seed(store, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ state: "completed", acceptedHead: headSha })
        .where(eq(q.t.workItem.id, id)),
    ),
  );

// Why: Started as the owner starts it, because more work begins like the work that it goes on from.
async function reviewed(text = "labels\n") {
  const at = join(root, `case-${++made}`);
  const { path } = await ownersFolder(join(at, `shelf-${made}`));
  const added = await folders.register({ actor, path, branch: "master", name: null });
  if (!added.ok) throw new Error(added.message);
  const { id } = added.repository;
  const copy = join(root, "copies", `${id.slice("local:".length)}.git`);
  const checkout = join(at, "checkout");
  await gitIn(root, "clone", "--quiet", copy, checkout);
  const base = await gitIn(checkout, "rev-parse", "HEAD");
  const commit = async (words: string) => {
    writeFileSync(join(checkout, "labels.txt"), words);
    await gitIn(checkout, "add", "--all");
    await gitIn(checkout, "commit", "--quiet", "--message=Label the shelves");
    const head = await gitIn(checkout, "rev-parse", "HEAD");
    await gitIn(checkout, "push", "--quiet", copy, `HEAD:refs/heads/paws/case-${made}-${head}`);
    return head;
  };
  const started = await saveAndStartWork(store, {
    ...{ actor, title: "Label the shelves", brief: "Add labels.", acceptanceCriteria: null },
    ...{ repository: id, idempotencyKey: `start-${made}`, now: 1 },
  });
  if (!started.ok) throw new Error(started.refusal.message);
  const head = await commit(text);
  await pass(started.item.id, base, head);
  return { path, base, head, commit, item: (await getWorkItem(store, started.item.id))! };
}

async function api(
  method: string,
  input: { item?: string; body?: unknown },
  by: WorkspacePrincipal | undefined = owner,
  csrf: string | null = session.csrfToken,
  using: typeof folders | undefined = folders,
) {
  const query = input.item === undefined ? "" : `?${new URLSearchParams({ item: input.item })}`;
  const response = await handleLocalChangeRequest(
    new Request(`http://127.0.0.1:8787${LOCAL_CHANGE_PATH}${query}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(csrf === null ? {} : { "x-paws-csrf": csrf }),
      },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
    }),
    { folders: using, principal: by, session },
  );
  const text = await response.text();
  expect(text).not.toContain(root);
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const ask = async (itemId: string, more: object = {}, message = "Use bigger letters.") => {
  const response = await handleSessionMessage(
    new Request("http://127.0.0.1:8787/api/session/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-paws-csrf": session.csrfToken },
      body: JSON.stringify({
        ...{ itemId, message, requestId: crypto.randomUUID() },
        ...{ startFresh: true, continueChange: true, ...more },
      }),
    }),
    {
      ...{ store, principal: owner, session, sessionIds: [nativeItemVisibilityKey(itemId)] },
      ...{ send: async () => "sent" as const, now: () => 5 },
    },
  );
  return { status: response!.status, body: (await response!.json()) as { error?: string } };
};

test("the page shows a change and accepts exactly that one", async () => {
  const { item, base, head, path } = await reviewed();
  const seen = await api("GET", { item: item.id });
  expect(seen).toMatchObject({
    status: 200,
    body: {
      ...{ itemId: item.id, baseSha: base, headSha: head, accepted: null, moreWork: null },
      ...{ folder: { name: expect.stringMatching(/^shelf-/), branch: "master", removed: false } },
      suggestedBranch: item.branchName,
    },
  });
  const body = { itemId: item.id, baseSha: base, headSha: head, newBranch: item.branchName };
  expect(await api("POST", { body: { ...body, newBranch: "-x" } })).toEqual({
    status: 200,
    body: { outcome: "refused", reason: "bad_name" },
  });
  expect((await api("POST", { body: { ...body, headSha: base } })).body).toEqual({
    outcome: "refused",
    reason: "outdated_review",
  });
  expect((await api("POST", { body })).body).toEqual({
    ...{ outcome: "accepted", branch: item.branchName, head },
  });
  expect(await gitIn(path, "rev-parse", item.branchName)).toBe(head);
  expect((await api("GET", { item: item.id })).body.accepted).toEqual({
    branch: item.branchName,
    at: expect.any(Number),
  });
}, 30_000);

test("only the owner's own page may accept", async () => {
  const { item, base, head, path } = await reviewed();
  const body = { itemId: item.id, baseSha: base, headSha: head, newBranch: item.branchName };
  const member = { ...owner, role: "member" } as WorkspacePrincipal;
  const stranger = { ...owner, workspaceId: "01JZREVIEWS00000000000000X" } as WorkspacePrincipal;
  for (const csrf of [null, "another-token"])
    expect((await api("POST", { body }, owner, csrf)).status).toBe(403);
  expect((await api("POST", { body }, member)).status).toBe(403);
  expect((await api("POST", { body }, stranger)).body.reason).toBe("outdated_review");
  expect((await api("PUT", { body })).status).toBe(405);
  for (const wrong of [{}, { ...body, headSha: "main" }, { ...body, path: "/x" }, [], "x"])
    expect((await api("POST", { body: wrong })).status).toBe(400);
  for (const other of [member, stranger])
    expect(await api("GET", { item: item.id }, other)).toEqual({ status: 200, body: null });
  expect((await api("GET", { item: "none" })).body).toBeNull();
  expect(await gitIn(path, "branch", "--list", "--format=%(refname:short)")).toBe("master");
}, 30_000);

test("without a session, or on a Paws without folders, there is nothing to see", async () => {
  const send = (method: string, principal?: WorkspacePrincipal) =>
    handleLocalChangeRequest(
      new Request(`http://127.0.0.1:8787${LOCAL_CHANGE_PATH}?item=x`, { method }),
      { folders: undefined, principal },
    );
  expect((await send("GET")).status).toBe(401);
  expect((await send("POST")).status).toBe(401);
  expect(await (await send("GET", owner)).json()).toBeNull();
  expect((await send("POST", owner)).status).toBe(403);
});

test("more work goes on from the change, and accepting it finishes both", async () => {
  const first = await reviewed();
  const waiting = `waits-${first.item.id}`;
  await seed(store, (q) =>
    q.orm.insert(q.t.workItem).values({
      ...{ id: waiting, delegationId: waiting, title: waiting, state: "queued" },
      ...{ position: 0, branchName: `paws/${waiting}`, createdAt: 1 },
    }),
  );
  await store.transaction((q) =>
    saveItemDependenciesSteps(q, waiting, [{ kind: "item", ref: first.item.id }]),
  );

  expect(await ask(first.item.id)).toEqual({ status: 200, body: expect.anything() });
  const { moreWork } = (await api("GET", { item: first.item.id })).body;
  const next = (await listWorkItems(store)).find(({ key }) => key === moreWork.key)!;
  expect(moreWork.title).toBe("Label the shelves");
  expect(next.brief?.issue.description).toContain("Use bigger letters.");
  expect(next.delivery).toBe("local_branch");
  expect(next).toMatchObject({
    continuesItemId: first.item.id,
    continuesBranch: first.item.branchName,
  });
  // Invariant: One change goes on in one place.
  expect((await ask(first.item.id)).status).toBe(409);

  const head = await first.commit("LABELS\n");
  await pass(next.id, first.base, head);
  expect(await itemReadiness(store, waiting, "start")).toBe("blocked");
  expect((await ask(next.id)).status).toBe(200);
  const third = (await listWorkItems(store)).find((item) => item.continuesItemId === next.id);
  expect(third?.continuesBranch).toBe(first.item.branchName);
  const body = { baseSha: first.base, headSha: head, newBranch: "paws/both" };
  expect((await api("POST", { body: { itemId: next.id, ...body } })).body.outcome).toBe("accepted");
  expect(await itemReadiness(store, waiting, "start")).toBeNull();
  expect((await getWorkItem(store, first.item.id))?.deliveredHead).toBe(head);
}, 30_000);

test("the owner can ask again after more work was cancelled", async () => {
  const { item } = await reviewed();
  expect((await ask(item.id)).status).toBe(200);
  const { moreWork } = (await api("GET", { item: item.id })).body;
  const next = (await listWorkItems(store)).find(({ key }) => key === moreWork.key)!;
  await seed(store, (q) =>
    q.orm.update(q.t.workItem).set({ state: "cancelled" }).where(eq(q.t.workItem.id, next.id)),
  );
  expect((await api("GET", { item: item.id })).body.moreWork).toBeNull();
  expect((await ask(item.id)).status).toBe(200);
  expect((await api("GET", { item: item.id })).body.moreWork.key).not.toBe(moreWork.key);
}, 30_000);

test("more work needs a finished change, and says so", async () => {
  const { item } = await reviewed();
  expect((await ask(item.id, { startFresh: false })).status).toBe(400);
  expect((await ask(item.id, { startFresh: undefined })).status).toBe(400);
  expect((await ask(item.id, { continueChange: "yes" })).status).toBe(400);
  await seed(store, (q) =>
    q.orm.update(q.t.workItem).set({ acceptedHead: null }).where(eq(q.t.workItem.id, item.id)),
  );
  const answer = await ask(item.id);
  expect([answer.status, answer.body.error]).toEqual([
    409,
    "This work has no finished change of a local folder to continue.",
  ]);
  expect((await store.run((q) => getWorkItemSteps(q, item.id)))?.state).toBe("completed");
}, 30_000);
