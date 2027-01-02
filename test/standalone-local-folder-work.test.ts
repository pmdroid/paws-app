import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  getWorkItem,
  insertQueuedItem,
  listOutbox,
  openLocalWorkspace,
  type Db,
  type WorkspaceSession,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import {
  createLocalRepositories,
  handleLocalRepositoriesRequest,
  LOCAL_REPOSITORIES_PATH,
} from "../src/local-repositories";
import { holdForPolicyOutage } from "../src/loop/policy-outage";
import { queueWaitingFor } from "../src/loop/queue-waiting-for";
import { repositoryAnswer } from "../src/loop/repository-selection";
import { itemRunnerVerdictsOutcomeSteps } from "../src/runner-placement";
import type { WorkspacePrincipal } from "../src/workspace";
import { folderState, gitIn, ownersFolder } from "./local-folder";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

const actor = { workspaceId: "01JZFOLDERS00000000000000W", userId: "01JZFOLDERS00000000000000U" };
const FOLDER = "local:01MAS1AN6PFM13C1SRYKEESW02";
const OTHER = "local:01MAS1AN6PFM13C1SRYKEESW03";
const bound = (owner: string) => ({ owner, repo: "", remoteUrl: "" });

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function database(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanup.push(close);
  return db;
}

const named = (db: Db, id: string, name: string, workspaceId = actor.workspaceId) =>
  seed(db, (q) =>
    q.orm.insert(q.t.localRepository).values({
      id: id as `local:${string}`,
      workspaceId,
      name,
      path: `/home/ada/private/${name}`,
      branch: "trunk",
      registeredAt: 1,
      removedAt: null,
    }),
  );

async function api(principal: Partial<WorkspacePrincipal> | null = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paws-folder-work-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = await database();
  await openLocalWorkspace(store, { ...actor, now: 1 });
  const printed: string[] = [];
  cleanup.push(setJournalSink((line) => printed.push(line)));
  const folders = createLocalRepositories({
    store,
    root: join(root, "copies"),
    vmProviders: async () => ["host"],
  });
  const session = { csrfToken: "csrf-token-0123456789" } as WorkspaceSession;
  const send = async (
    method: string,
    path = "",
    body?: unknown,
    csrf: string | null = session.csrfToken,
  ) => {
    const response = await handleLocalRepositoriesRequest(
      new Request(`http://127.0.0.1:8787${LOCAL_REPOSITORIES_PATH}${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(csrf === null ? {} : { "x-paws-csrf": csrf }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        folders,
        session,
        principal: principal
          ? { ...actor, role: "admin", authenticatedAt: 1, teamIds: [], ...principal }
          : undefined,
      },
    );
    const text = await response.text();
    return { status: response.status, text, body: text ? JSON.parse(text) : null };
  };
  return { root, printed, send };
}

test("the owner adds and removes a folder, and no answer or log line says where it is", async () => {
  const { root, printed, send } = await api();
  const { path } = await ownersFolder(join(root, "widgets"));
  const before = folderState(path);
  const added = await send("POST", "", { path });
  expect([added.status, added.body]).toEqual([
    201,
    { id: expect.stringMatching(/^local:[0-9A-Z]{26}$/), name: "widgets", branch: "master" },
  ]);
  const listed = await send("GET");
  expect(listed.status).toBe(200);
  expect(listed.body).toEqual({ folders: [added.body] });
  expect(listed.text).not.toContain(root);
  const again = await send("POST", "", { path });
  expect([again.status, again.body.reason]).toEqual([400, "taken"]);
  const broken = await ownersFolder(join(root, "broken"));
  await gitIn(broken.path, "config", "--file=.git/config", "include.path", "/x");
  const refused = await send("POST", "", { path: broken.path });
  expect([refused.status, refused.body.reason]).toEqual([400, "unsafe_config"]);
  const absent = await send("POST", "", { path: join(root, "absent") });
  expect(absent.status).toBe(400);
  const id = encodeURIComponent(added.body.id);
  expect((await send("DELETE", `/${id}`)).status).toBe(200);
  expect((await send("DELETE", `/${id}`)).status).toBe(404);
  expect((await send("GET")).body).toEqual({ folders: [] });
  expect((await send("DELETE", "/%zz")).status).toBe(404);
  expect(folderState(path)).toEqual(before);
  const said = JSON.stringify([
    printed,
    ...[added, again, refused, absent].map(({ text }) => text),
  ]);
  expect(said).not.toContain(root);
}, 30_000);

test("the owner's list tells Git folders apart, and no log line says what is in it", async () => {
  const { root, printed, send } = await api();
  const { path } = await ownersFolder(join(root, "widgets"));
  mkdirSync(join(root, "photos"));
  const first = await send("POST", "/browse", { path: root });
  expect(first.status).toBe(200);
  expect(first.body.parent).toBe(dirname(root));
  expect(first.body.folders).toEqual([
    {
      name: "photos",
      path: join(root, "photos"),
      open: true,
      git: false,
      refusal: null,
      added: false,
    },
    { name: "widgets", path, open: true, git: true, refusal: null, added: false },
  ]);
  expect((await send("POST", "", { path })).status).toBe(201);
  const inside = await send("POST", "/browse", { path });
  expect(inside.body.folder).toMatchObject({ name: "widgets", git: true, added: true });
  const absent = await send("POST", "/browse", { path: join(root, "absent") });
  expect([absent.status, absent.body]).toEqual([400, { error: "Paws found no folder there." }]);
  expect(printed.join()).not.toContain(root);
}, 30_000);

test("a request that is not the owner's own changes nothing", async () => {
  const owner = await api();
  const { path } = await ownersFolder(join(owner.root, "widgets"));
  for (const csrf of [null, "another-token"])
    expect((await owner.send("POST", "", { path }, csrf)).status).toBe(403);
  expect(await owner.send("GET")).toMatchObject({ status: 200, body: { folders: [] } });
  expect((await owner.send("GET", "/inspect")).status).toBe(405);
  expect((await owner.send("POST", "/inspect", { path }, null)).status).toBe(403);
  expect((await owner.send("PUT", "/inspect", { path }, null)).status).toBe(403);
  expect((await owner.send("GET", "/browse")).status).toBe(405);
  expect((await owner.send("POST", "/browse", { path: null }, null)).status).toBe(403);
  for (const body of [{ path: 7 }, {}, []])
    expect((await owner.send("POST", "/browse", body)).status).toBe(400);
  expect((await owner.send("POST", "", { path: 7 })).status).toBe(400);
  expect((await owner.send("POST", "", { path, branch: ["master"] })).status).toBe(400);
  const member = await api({ role: "member" });
  expect((await member.send("GET")).status).toBe(403);
  expect((await member.send("POST", "/inspect", { path })).status).toBe(403);
  expect((await member.send("PUT", "/inspect", { path })).status).toBe(403);
  expect((await member.send("POST", "", { path })).status).toBe(403);
  expect((await member.send("POST", "/browse", { path: null })).status).toBe(403);
  const nobody = await api(null);
  expect((await nobody.send("GET")).status).toBe(401);
  expect((await nobody.send("POST", "/inspect", { path })).status).toBe(401);
  expect((await nobody.send("PUT", "/inspect", { path })).status).toBe(401);
  expect((await nobody.send("POST", "", { path })).status).toBe(401);
  expect((await nobody.send("POST", "/browse", { path: null })).status).toBe(401);
  for (const { root } of [owner, member, nobody])
    expect(existsSync(join(root, "copies"))).toBe(false);
}, 30_000);

test("a question about the repository is answered with a folder's name, number or ID", () => {
  const folders = [bound(FOLDER), bound(OTHER)];
  const names = new Map([
    [FOLDER, "widgets"],
    [OTHER, "Site"],
  ]);
  for (const answer of ["site", " Site ", "2", OTHER.toLowerCase()])
    expect(repositoryAnswer(answer, folders, names)).toEqual(folders[1]!);
  for (const answer of ["", "3", "/home/ada/site", "site/"])
    expect(repositoryAnswer(answer, folders, names)).toBeNull();
});

test("work that no runner takes says the folder's name", async () => {
  const db = await database();
  const { pair, queue, workspace } = await workspaceWithRunners(db);
  await named(db, FOLDER, "widgets", workspace.id);
  await queue("item");
  await seed(
    db,
    (q) =>
      q.orm
        .insert(q.t.workspaceRepository)
        .values({ workspaceId: workspace.id, repository: FOLDER, teamId: "team" }),
    (q) =>
      q.orm
        .update(q.t.workItemRepository)
        .set(bound(FOLDER))
        .where(eq(q.t.workItemRepository.itemId, "item")),
  );
  const waiting = async () =>
    queueWaitingFor(
      await db.run((q) =>
        itemRunnerVerdictsOutcomeSteps(q, db, { itemId: "item", agent: "claude", now: NOW }),
      ),
      false,
      "slots",
    ).text;
  expect(await waiting()).toBe("No runner can take widgets: it has no issue VM yet");
  const runnerId = await pair("agentbox");
  await seed(db, (q) =>
    q.orm.update(q.t.runner).set({ status: "paused" }).where(eq(q.t.runner.id, runnerId)),
  );
  expect(await waiting()).toContain("widgets");
  expect(await waiting()).not.toContain("local:");
});

test("a folder without usable settings is asked about by its name and its own branch", async () => {
  const db = await database();
  await openLocalWorkspace(db, { ...actor, now: 1 });
  await named(db, FOLDER, "widgets");
  await insertQueuedItem(db, { id: "item", sessionKey: "ses-item", now: 0 });
  await holdForPolicyOutage(db, {
    item: (await getWorkItem(db, "item"))!,
    repository: FOLDER,
    unreadable: {
      message: "No .agents/paws.yaml on main",
      path: ".agents/paws.yaml",
      main: "a".repeat(40),
      commit: null,
    },
    now: 10,
  });
  const [question] = await db.run((q) => q.all(q.orm.select().from(q.t.question)));
  expect(question?.body).toStartWith(
    "widgets has no usable `.agents/paws.yaml` on `trunk` (No .agents/paws.yaml on `trunk`)",
  );
  const shown = JSON.stringify([question, await listOutbox(db)]);
  expect(shown).not.toContain("/home/ada");
  expect(question?.body).not.toContain("local:");
});
