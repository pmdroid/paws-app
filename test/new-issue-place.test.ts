import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { setWorkspacePluginSwitchSteps, type Db } from "../src/db";
import {
  createFakeIssueProvider,
  createFakeIssueSource,
  type FakeIssueSource,
  type RepositoryTracker,
} from "../src/plugins";
import { startServer } from "../src/server";
import {
  handleNewIssuePlace,
  NEW_ISSUE_PLACE_PATH,
  type NewIssuePlaces,
} from "../src/tracker-issues";
import { createWorkspaceAccess, issueWorkspaceSession, WORKSPACE_COOKIE } from "../src/workspace";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSourceHost } from "./wire-sources";

const REPOSITORY = "acme/app";
const ENG = { id: "eng", name: "Engineering" };
const ART = { id: "art", name: "Art" };
const OPS = { id: "ops", name: "Operations" };

let store: { db: Db; close(): Promise<void> };
let stop: (() => Promise<void>)[];

beforeEach(async () => {
  store = await tempStore();
  stop = [];
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspace).values({ id: "w", name: "Acme", createdAt: 1 }),
  );
  for (const role of ["admin", "member"])
    await seed(
      store.db,
      (q) =>
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: role, linearUserId: role, name: role, email: role }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "w",
          userId: role,
          role,
          source: "manual",
          active: 1,
          checkedAt: 1,
        }),
    );
});

afterEach(async () => {
  for (const end of stop) await end();
  await store.close();
});

function trackerNamed(name: string, label: string): FakeIssueSource {
  const source = createFakeIssueSource();
  return Object.assign(source, { label, definition: { ...source.definition, name } });
}

/* Why: Two trackers to connect, and one that keeps its issues with the code. */
async function boot() {
  const trackers = { one: trackerNamed("one", "Tracker One"), two: trackerNamed("two", "Two") };
  const codeIssues = createFakeIssueProvider({ instance: "code-issues" });
  const repositoryTracker = {
    label: "Code Issues",
    definition: { ...trackers.one.definition, name: "code-issues" },
    create: () => ({ provider: codeIssues }),
  } as unknown as RepositoryTracker;
  const { host, intake, newIssuePlaces } = await wireSourceHost(store.db, {
    issueSources: Object.values(trackers),
    repositoryTracker,
  });
  stop.push(
    () => host.stop(),
    () => intake.stop(),
  );
  const own = { takes: true };
  return {
    ...{ host, codeIssues, own, places: newIssuePlaces },
    find: (repository: string | null = REPOSITORY) => newIssuePlaces.find("w", repository),
    async connect(name: "one" | "two", places = [ENG, ART]) {
      const source = trackers[name];
      source.direct = { account: { id: `account-${name}`, name: "Acme" }, webhookSecret: "s" };
      expect((await host.saveSettings("w", name, { site: "acme" })).ok).toBe(true);
      const callbackUrl = "https://paws.example.test/callback";
      const done = await host.connect("w", name, { userId: "admin", callbackUrl });
      expect(done).toMatchObject({ ok: true, kind: "connected" });
      const { instance } = host.activeFor("w", name)!.install;
      const remote = source.remote(instance);
      remote.newIssuePlaces = [...places];
      return remote;
    },
    async takeIssues(installationId = "8") {
      const values = { workspaceId: "w", secretId: "s", installationId };
      await seed(store.db, (q) =>
        q.orm
          .insert(q.t.workspaceGithubConnection)
          .values(values)
          .onConflictDoUpdate({ target: q.t.workspaceGithubConnection.workspaceId, set: values }),
      );
      const { definition } = repositoryTracker;
      if (!intake.provider("code-issues"))
        intake.register(
          { instance: "code-issues", definition, provider: codeIssues },
          {
            repository: REPOSITORY,
            install: { workspaceId: "w", label: "Code Issues" },
            active: async () => own.takes,
          },
        );
    },
    async teamOf(...teams: string[]) {
      for (const teamId of teams)
        await seed(store.db, (q) =>
          q.orm
            .insert(q.t.workspaceRepository)
            .values({ workspaceId: "w", repository: "Acme/App", teamId }),
        );
    },
  };
}

async function call(places: NewIssuePlaces, method: string, body?: unknown, role = "admin") {
  const query = method === "GET" ? `?source=${body}` : "";
  const response = await handleNewIssuePlace(
    new Request(`https://paws.example.test${NEW_ISSUE_PLACE_PATH}${query}`, {
      method,
      ...(method === "PUT"
        ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
        : {}),
    }),
    { store: store.db, places, principal: { workspaceId: "w", userId: role, role } },
  );
  return { status: response.status, answer: JSON.parse(await response.text()) };
}

async function choose(places: NewIssuePlaces, source: string, placeId: string | null) {
  const { connection, revision } = (await call(places, "GET", source)).answer;
  return call(places, "PUT", { source, connection, placeId, expectedRevision: revision });
}

const at = (source: string, place: { id: string }) => ({ kind: "place", source, place });

test("without a choice, new work goes to the only place there is", async () => {
  const { find, connect } = await boot();
  expect(await find()).toEqual({ kind: "none" });
  const remote = await connect("one", [ENG]);
  const found = await find(null);
  expect(found).toMatchObject({ ...at("one", ENG), label: "Tracker One" });
  // Why: The answer is all that is needed to make the issue.
  if (found.kind !== "place") throw new Error("There is no place");
  const made = await found.provider.create!({
    ...{ id: "request", place: found.place.id, title: "Fix it", body: "", workUrl: null },
  });
  expect(made).toMatchObject({ kind: "created", externalId: "new-request", team: ENG });
  remote.newIssuePlaces = [];
  expect(await find()).toEqual({ kind: "none" });
});

test("several places, or two trackers, need an admin's choice", async () => {
  const { find, connect, places, host } = await boot();
  const remote = await connect("one", [ENG, ART, OPS]);
  const several = {
    kind: "choose",
    reason:
      "New issues can go to several places. An admin has to choose one in Workspace › Plugins › Tracker One.",
  };
  expect(await find()).toEqual(several as never);
  const fact = { name: "Place for new issues", text: several.reason };
  expect((await host.status("w", "one")).facts).toContainEqual(fact);
  // Why: The last one is on the second page of places.
  expect((await choose(places, "one", OPS.id)).status).toBe(200);
  expect(await find()).toMatchObject(at("one", OPS));
  expect((await host.status("w", "one")).facts).not.toContainEqual(fact);

  expect((await choose(places, "one", null)).status).toBe(200);
  remote.newIssuePlaces = [ENG];
  await connect("two", [ART]);
  expect(await find()).toMatchObject({
    kind: "choose",
    reason: expect.stringContaining(
      "Workspace › Plugins › Tracker One or Workspace › Plugins › Two",
    ),
  });
  expect((await choose(places, "two", ART.id)).status).toBe(200);
  expect(await find()).toMatchObject(at("two", ART));
  expect((await call(places, "GET", "one")).answer).toMatchObject({
    ...{ chosen: null, elsewhere: "Two", places: [ENG] },
  });
});

test("the repository's only team comes before the choice, and a deleted team doesn't count", async () => {
  const { find, connect, places, teamOf } = await boot();
  const remote = await connect("one", [ENG, ART]);
  await teamOf("art");
  expect(await find()).toMatchObject(at("one", ART));
  expect(await find("acme/other")).toMatchObject({ kind: "choose" });
  await choose(places, "one", ENG.id);
  expect(await find()).toMatchObject(at("one", ART));
  remote.newIssuePlaces = [ENG, OPS];
  expect(await find()).toMatchObject(at("one", ENG));
  await teamOf("ops", "eng");
  // Why: With two teams left the repository no longer says which one.
  expect(await find()).toMatchObject(at("one", ENG));
  await connect("two", [OPS]);
  await choose(places, "two", OPS.id);
  expect(await find()).toMatchObject(at("two", OPS));
});

test("a chosen place that is gone asks for another one", async () => {
  const { find, connect, places, host } = await boot();
  const remote = await connect("one");
  await choose(places, "one", ART.id);
  remote.newIssuePlaces = [ENG];
  const reason =
    "Art is gone in Tracker One, or Paws may not use it any more. An admin has to choose another place for new issues in Workspace › Plugins › Tracker One.";
  expect(await find()).toEqual({ kind: "choose", reason });
  const { facts } = await host.status("w", "one");
  expect(facts).toContainEqual({ name: "Place for new issues", text: reason });
});

test("a choice ends with the connection that it was made for", async () => {
  const { find, connect, places, host } = await boot();
  await connect("one");
  await connect("two", [OPS]);
  await choose(places, "one", ART.id);
  expect(await find()).toMatchObject(at("one", ART));
  await host.disconnect("w", "one");
  expect(await find()).toMatchObject(at("two", OPS));
  await connect("one");
  expect(await find()).toMatchObject({ kind: "choose" });
  expect((await call(places, "GET", "one")).answer).toMatchObject({ chosen: null, revision: 1 });
});

test("a tracker that doesn't answer leaves the place open instead of none", async () => {
  const { find, connect, places, host } = await boot();
  const remote = await connect("one", [ENG]);
  const down = () => void remote.failures.set("places", [new Error("It is down.")]);
  down();
  await expect(find()).rejects.toThrow("It is down.");
  down();
  expect((await call(places, "GET", "one")).status).toBe(503);
  down();
  expect((await host.status("w", "one")).connected).toBe(true);
  remote.connected = { connected: false, reason: "Sign in again." };
  await expect(find()).rejects.toThrow("Sign in again.");
});

test("a tracker with the code's issues takes work of the repositories where it is on", async () => {
  const { find, connect, places, takeIssues, own } = await boot();
  await takeIssues();
  expect(await find(null)).toEqual({ kind: "none" });
  expect(await find("acme/other")).toEqual({ kind: "none" });
  expect(await find("Acme/App")).toMatchObject(at("code-issues", { id: "place-1" }));
  await connect("one", [ENG]);
  expect(await find()).toMatchObject({ kind: "choose" });
  expect(await find(null)).toMatchObject(at("one", ENG));
  expect((await call(places, "GET", "code-issues")).answer.places).toEqual([
    { id: "repository", name: "The repository of the work" },
  ]);
  expect((await choose(places, "code-issues", "repository")).status).toBe(200);
  expect(await find()).toMatchObject(at("code-issues", { id: "place-1" }));
  // Why: The admin chose this tracker, so work that it can't take goes to no other one.
  expect(await find(null)).toEqual({ kind: "none" });
  own.takes = false;
  await expect(find()).rejects.toThrow("right now");
  await takeIssues("9");
  expect(await find(null)).toMatchObject(at("one", ENG));
  const switched = { id: "issue-provider:code-issues", enabled: false, expectedRevision: 0 };
  await store.db.transaction((q) =>
    setWorkspacePluginSwitchSteps(q, { workspaceId: "w", userId: "admin" }, switched, 1),
  );
  expect(await find()).toMatchObject(at("one", ENG));
});

test("only an admin changes the place, for the list that they saw", async () => {
  const { connect, places } = await boot();
  await connect("one");
  const { connection } = (await call(places, "GET", "one")).answer;
  const edit = { source: "one", connection, placeId: ART.id, expectedRevision: 0 };
  expect((await call(places, "GET", "gone")).answer).toBeNull();
  for (const stale of [
    { ...edit, connection: "another" },
    { ...edit, placeId: "unknown" },
    { ...edit, expectedRevision: 1 },
    { ...edit, source: "two" },
  ])
    expect((await call(places, "PUT", stale)).status).toBe(409);
  expect((await call(places, "PUT", { ...edit, extra: 1 })).status).toBe(400);

  const sessions = Object.fromEntries(
    await Promise.all(
      ["admin", "member"].map(async (userId) => [
        userId,
        await issueWorkspaceSession(store.db, { workspaceId: "w", userId, now: Date.now() }),
      ]),
    ),
  );
  const ready = Promise.withResolvers<ReturnType<typeof createWorkspaceAccess>>();
  const server = startServer({
    ...{ port: 0, hostname: "127.0.0.1", db: store.db, workspaceAccess: ready.promise },
    newIssuePlace: (request, principal) =>
      handleNewIssuePlace(request, { store: store.db, places, principal }),
  });
  stop.push(async () => void (await server.stop(true)));
  const origin = `http://127.0.0.1:${server.port}`;
  ready.resolve(createWorkspaceAccess({ store: store.db, publicUrl: origin, clientId: "fixture" }));
  const put = async (who: "admin" | "member", csrf = sessions[who].session.csrfToken) =>
    (
      await fetch(origin + NEW_ISSUE_PLACE_PATH, {
        method: "PUT",
        headers: {
          ...{ origin, "content-type": "application/json", "x-paws-csrf": csrf },
          cookie: `${WORKSPACE_COOKIE}=${sessions[who].token}`,
        },
        body: JSON.stringify(edit),
      })
    ).status;
  expect(await put("member")).toBe(403);
  expect(await put("admin", "wrong")).toBe(403);
  expect((await call(places, "GET", "one")).answer.chosen).toBeNull();
  expect(await put("admin")).toBe(200);
  expect(await put("admin")).toBe(409);
  expect((await call(places, "GET", "one")).answer).toMatchObject({ chosen: ART, revision: 1 });
  expect((await call(places, "GET", "one", "member")).status).toBe(403);

  // Security: A person who was an admin when the request came in may not be one any more.
  await seed(store.db, (q) =>
    q.orm
      .update(q.t.workspaceMember)
      .set({ role: "member" })
      .where(eq(q.t.workspaceMember.userId, "admin")),
  );
  expect((await call(places, "PUT", { ...edit, expectedRevision: 1 })).status).toBe(403);
  const audit = await store.db.run((q) => q.all(q.orm.select().from(q.t.workspaceAccessAudit)));
  expect(audit.filter(({ action }) => action === "settings.new_issue_place")).toMatchObject([
    { userId: "admin", subject: expect.stringContaining('"name":"Art"') },
  ]);
});
