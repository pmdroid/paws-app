import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createJiraIssueSource } from "../packages/plugin-jira/src/plugin";
import { createLinearSource, linearSourceDefinition } from "../packages/plugin-linear/src/linear";
import {
  insertQueuedItem,
  itemTrackerSessionSteps,
  putWorkspaceUserSteps,
  setWorkspacePluginSwitchSteps,
  syncWorkspaceMemberSteps,
  type Db,
} from "../src/db";
import type { IssueSource } from "../src/plugins";
import { seed } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { withTrackers } from "./tracker-settings";
import { callPluginPage, trackerAdministration } from "./trackers";
import { wireSourceHost } from "./wire-sources";

const LINEAR = "issue-provider:linear";
const SESSION = ["mirrorQuestions", "sessionDone", "sessionQuietMinutes"];
const PEOPLE = { ada: "admin", sam: "member", kim: "member" } as const;
type Person = keyof typeof PEOPLE;

let store: { db: Db; close(): Promise<void> };
let db: Db;
let stops: (() => Promise<void>)[];

beforeEach(async () => {
  store = await tempStore();
  db = withTrackers(store.db, [linearSourceDefinition]);
  stops = [];
  await db.transaction(function* (q) {
    yield* q.exec(
      q.orm
        .insert(q.t.workspace)
        .values({ id: "ws", linearOrganizationId: "org", name: "Acme", createdAt: 0 }),
    );
    for (const [id, role] of Object.entries(PEOPLE)) {
      yield* putWorkspaceUserSteps(q, {
        id,
        linearUserId: `linear-${id}`,
        name: id,
        email: `${id}@example.com`,
      });
      const member = { workspaceId: "ws", userId: id, role, active: true, teamIds: [], now: 1 };
      yield* syncWorkspaceMemberSteps(q, member);
    }
  });
});

afterEach(async () => {
  for (const stop of stops) await stop();
  await store.close();
});

async function site(sources: readonly IssueSource[]) {
  const { host, intake } = await wireSourceHost(db, {
    issueSources: sources,
    sourceFetch: (async () => {
      throw new Error("No test calls a tracker.");
    }) as unknown as typeof fetch,
  });
  stops.push(() => intake.stop());
  const plugins = trackerAdministration(db, host);
  const call = (who: Person, method: string, path: string, body?: unknown) =>
    callPluginPage(
      db,
      plugins,
      { workspaceId: "ws", userId: who, role: PEOPLE[who] },
      method,
      path,
      { body },
    );
  const entry = async (who: Person, id = LINEAR) =>
    (await call(who, "GET", "")).answer.entries.find((shown: { id: string }) => shown.id === id);
  return {
    entry,
    call,
    async saveOwn(who: Person, values: object) {
      const { revision } = (await entry(who)).member;
      const body = { pluginId: LINEAR, expectedRevision: revision, values };
      return (await call(who, "PUT", "/values", body)).status;
    },
    async save(who: Person, values: object) {
      const { revision } = await entry(who);
      return (await call(who, "PUT", "", { id: LINEAR, expectedRevision: revision, values }))
        .status;
    },
  };
}

const linear = () => site([createLinearSource()]);

/* Why: A delegated issue: one person started it, or it only has an owner. */
async function item(id: string, people: { startedBy?: Person; owner?: Person }) {
  await insertQueuedItem(db, { id, title: id });
  await seed(
    db,
    (q) =>
      q.orm
        .update(q.t.workItem)
        .set({
          issueProvider: "linear",
          issueExternalId: id,
          issueKey: id,
          ownerUserId: people.owner ?? null,
        })
        .where(eq(q.t.workItem.id, id)),
    (q) =>
      q.orm.insert(q.t.workStart).values({
        itemId: id,
        workspaceId: "ws",
        idempotencyKey: id,
        mode: "code",
        proposedBy: "ada",
        proposedAt: 1,
        ...(people.startedBy ? { startedBy: people.startedBy, startedAt: 1 } : {}),
      }),
  );
}

const sessionOf = (id: string) => db.run((q) => itemTrackerSessionSteps(q, id));
const level = async (id: string) => (await sessionOf(id)).updates;

describe("the Linear plugin's session settings", () => {
  test("a member sets and clears their own level and can't change the workspace default", async () => {
    const paws = await linear();
    const own = async (who: Person) => {
      const { values, defaults } = (await paws.entry(who)).member;
      return [values.updates ?? null, defaults.updates];
    };
    expect(await own("sam")).toEqual([null, "standard"]);
    expect(await paws.saveOwn("sam", { updates: "quiet" })).toBe(200);
    expect(await own("sam")).toEqual(["quiet", "standard"]);
    expect(await own("kim")).toEqual([null, "standard"]);

    expect(await paws.save("sam", { updates: "detailed" })).toBe(403);
    expect(await paws.save("sam", { mirrorQuestions: false })).toBe(403);
    expect(await paws.saveOwn("sam", { mirrorQuestions: false })).toBe(400);
    expect(await paws.saveOwn("sam", { updates: "loud" })).toBe(400);
    expect(await own("sam")).toEqual(["quiet", "standard"]);

    expect(await paws.save("ada", { updates: "detailed" })).toBe(200);
    expect([await own("sam"), await own("kim")]).toEqual([
      ["quiet", "detailed"],
      [null, "detailed"],
    ]);
    expect(await paws.saveOwn("sam", {})).toBe(200);
    expect(await own("sam")).toEqual([null, "detailed"]);
  });

  test("whoever started the work decides its level, else its owner, else the workspace", async () => {
    const paws = await linear();
    await item("started", { startedBy: "sam", owner: "kim" });
    await item("owned", { owner: "kim" });
    await item("nobody", {});
    const levels = async () => [
      await level("started"),
      await level("owned"),
      await level("nobody"),
    ];
    expect(await levels()).toEqual(["standard", "standard", "standard"]);
    await paws.save("ada", { updates: "detailed" });
    await paws.saveOwn("kim", { updates: "standard" });
    expect(await levels()).toEqual(["detailed", "standard", "detailed"]);
    await paws.saveOwn("sam", { updates: "quiet" });
    expect(await levels()).toEqual(["quiet", "standard", "detailed"]);
  });

  test("an admin sets when the session finishes and whether questions show in Linear", async () => {
    const paws = await linear();
    await item("one", { startedBy: "sam" });
    const { schema } = await paws.entry("ada");
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(SESSION));
    const settled = {
      mirrorQuestions: false,
      sessionDone: "settled" as const,
      sessionQuietMinutes: 25,
    };
    expect(await paws.save("ada", settled)).toBe(200);
    expect(await sessionOf("one")).toEqual({ updates: "standard", ...settled });
    for (const sessionQuietMinutes of [0, 121, 1.5])
      expect(await paws.save("ada", { sessionQuietMinutes })).toBe(400);
  });

  test("a level saved before the plugin was switched off shows again when it is back", async () => {
    const paws = await linear();
    await item("one", { startedBy: "sam" });
    await paws.saveOwn("sam", { updates: "quiet" });
    const turn = (enabled: boolean, expectedRevision: number) =>
      db.transaction((q) =>
        setWorkspacePluginSwitchSteps(
          q,
          { workspaceId: "ws", userId: "ada" },
          { id: LINEAR, enabled, expectedRevision },
          1,
        ),
      );
    expect(await turn(false, 0)).toMatchObject({ status: 200 });
    expect(await paws.entry("sam")).toBeUndefined();
    expect(await turn(true, 1)).toMatchObject({ status: 200 });
    expect((await paws.entry("sam")).member.values).toEqual({ updates: "quiet" });
    expect(await level("one")).toBe("quiet");
  });

  test("a workspace with only Jira has none of them", async () => {
    const jira = await site([createJiraIssueSource()]);
    for (const who of ["ada", "sam"] as const) {
      const entry = await jira.entry(who, "issue-provider:jira");
      expect(entry.schema === undefined).toBe(who === "sam");
      const names = [entry.schema, entry.member.schema].flatMap((schema) =>
        Object.keys(schema?.properties ?? {}),
      );
      expect(names.filter((name) => ["updates", ...SESSION].includes(name))).toEqual([]);
      expect(await jira.entry(who)).toBeUndefined();
    }
  });
});

test("project controls require an active tracker and administrator, inherit defaults and reject stale writes", async () => {
  const paws = await linear();
  const id = "a4b5ee84-cffd-4a35-ab1e-2c4ed29dd52a";
  const get = () => paws.call("ada", "GET", "/projects");
  const write = (body: object) => paws.call("ada", "PUT", "/projects", body);
  expect((await get()).status).toBe(404);
  await item("p1", { startedBy: "sam" });
  await item("p2", { startedBy: "sam" });
  await seed(
    db,
    (q) =>
      q.orm.insert(q.t.issueSourceInstall).values({
        id: "test",
        workspaceId: "ws",
        source: "linear",
        instance: "tracker",
        state: "connected",
        accountId: "org",
        connectedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    (q) =>
      q.orm
        .insert(q.t.linearProjectTeam)
        .values({ workspaceId: "ws", projectId: id, teamId: "team", seenAt: 1 }),
    (q) => q.orm.update(q.t.workItem).set({ projectId: id }).where(eq(q.t.workItem.id, "p1")),
  );
  const project = await get();
  expect(project.status).toBe(200);
  expect(project.answer).toMatchObject({
    revision: 0,
    ceiling: null,
    projects: [{ id, teams: ["team"] }],
  });
  expect((await paws.call("sam", "GET", "/projects")).status).toBe(403);
  expect((await paws.call("sam", "PUT", "/projects", { revision: 0, ceiling: 3 })).status).toBe(
    403,
  );
  expect((await write({ revision: 0, ceiling: 3 })).status).toBe(200);
  const timing = { sessionDone: "settled", sessionQuietMinutes: 7 };
  const change = { revision: 1, projectId: id, override: { timing, runningLimit: 2 } };
  expect((await write({ ...change, projectId: "unrelated" })).status).toBe(404);
  expect((await write({ ...change, override: { timing, runningLimit: 4 } })).status).toBe(400);
  expect(
    (
      await write({
        ...change,
        override: { timing: { ...timing, sessionQuietMinutes: 121 }, runningLimit: 2 },
      })
    ).status,
  ).toBe(400);
  expect((await write(change)).status).toBe(200);
  expect((await write(change)).status).toBe(409);
  expect((await write({ revision: 2, ceiling: 1 })).status).toBe(400);
  expect(await sessionOf("p1")).toMatchObject(timing);
  expect((await sessionOf("p2")).sessionDone).toBe("pull_request");
  expect(
    (await write({ ...change, revision: 2, override: { timing: null, runningLimit: null } }))
      .status,
  ).toBe(200);
  expect((await sessionOf("p1")).sessionDone).toBe("pull_request");
  await seed(db, (q) => q.orm.update(q.t.issueSourceInstall).set({ state: "disconnected" }));
  expect((await get()).status).toBe(404);
});
