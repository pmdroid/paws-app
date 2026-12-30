import { afterEach, beforeEach, expect, test } from "bun:test";
import { createFakeIssueSource, type FakeIssueSource } from "../src/plugins";
import type { Db } from "../src/db";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { wireSourceHost } from "./wire-sources";

const NAME = "fake-source";
const PAWS = "https://paws.example.test/dashboard/";

let store: { db: Db; close(): Promise<void> };
let stop: (() => Promise<void>) | null;

beforeEach(async () => {
  store = await tempStore();
  stop = null;
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: null, name: "Acme", createdAt: 1 }),
  );
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspaceUser).values({
      id: "admin",
      linearUserId: "linear-admin",
      name: "Admin",
      email: "admin@example.test",
    }),
  );
  await seed(store.db, (q) =>
    q.orm.insert(q.t.workspaceMember).values({
      workspaceId: "workspace",
      userId: "admin",
      role: "admin",
      source: "manual",
      active: 1,
      checkedAt: Date.now(),
      revokedAt: null,
    }),
  );
});

afterEach(async () => {
  await stop?.();
  await store.close();
});

function starting(source: FakeIssueSource, url = "https://issues.example.test/iss-1") {
  const started: string[] = [];
  source.sessionStart = {
    hint: "Enter an issue key.",
    example: "FAKE-1",
    target: (input) =>
      /^FAKE-\d+$/.test(input)
        ? { kind: "issue", id: input }
        : { refused: "Enter an issue key like FAKE-1. Comments can't start work." },
    async start(_workspaceId, target, _pawsUrl, _signal, authorize, receive) {
      await authorize("acct");
      started.push(target.id);
      await receive(
        {
          sessionId: `session-${started.length}`,
          issueId: "iss-1",
          key: target.id,
          actorId: "actor-admin",
          createdAtMs: Date.now(),
        },
        `start-${started.length}`,
      );
      return { id: `session-${started.length}`, url };
    },
  };
  return started;
}

async function connected(source: FakeIssueSource) {
  const { host, intake, issueStarts } = await wireSourceHost(store.db, { issueSources: [source] });
  await host.start();
  intake.start();
  stop = async () => {
    await host.stop();
    await intake.stop();
  };
  expect((await host.saveSettings("workspace", NAME, { site: "acme" })).ok).toBe(true);
  source.direct = {
    account: { id: "acct", name: "Acme" },
    actor: { id: "actor-admin" },
    webhookSecret: "install-secret",
  };
  const connect = () =>
    host.connect("workspace", NAME, {
      userId: "admin",
      callbackUrl: `https://paws.example.test/issue-sources/${NAME}/callback`,
    });
  source.remote(NAME).addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Sort widgets" });
  source.remote(NAME).users.set("actor-admin", {
    id: "actor-admin",
    name: "Admin",
    email: "admin@example.test",
  });
  if (!issueStarts) throw new Error("Expected the starts.");
  return { host, intake, starts: issueStarts, connect };
}

test("a tracker is offered once it is connected, with its own hint and example", async () => {
  const source = createFakeIssueSource();
  starting(source);
  const { starts, connect } = await connected(source);
  expect(await starts.trackers("workspace")).toEqual([]);
  expect((await connect()).ok).toBe(true);
  expect(await starts.trackers("workspace")).toEqual([
    { source: NAME, label: "Fake source", hint: "Enter an issue key.", example: "FAKE-1" },
  ]);
});

test("a tracker without the part is neither offered nor started", async () => {
  const source = createFakeIssueSource();
  const { starts, connect } = await connected(source);
  await connect();
  expect(await starts.trackers("workspace")).toEqual([]);
  expect(await starts.start("workspace", { source: NAME, target: "FAKE-1" }, PAWS)).toEqual({
    refused: "This tracker can't start work from here.",
  });
});

test("an issue starts one piece of work, and a second start opens it", async () => {
  const source = createFakeIssueSource();
  const started = starting(source);
  const { intake, starts, connect } = await connected(source);
  await connect();
  const input = { source: NAME, target: "FAKE-1" };
  expect(await starts.start("workspace", input, PAWS)).toEqual({
    id: "session-1",
    url: "https://issues.example.test/iss-1",
    label: "Fake source",
  });
  await intake.drain();
  expect(await starts.start("workspace", input, PAWS)).toEqual({
    existing: "/dashboard/issues/FAKE-1",
  });
  expect(started).toEqual(["FAKE-1"]);
});

test("a link to a site that the plugin does not name is left out", async () => {
  const source = createFakeIssueSource();
  starting(source, "https://issues.example.test.attacker.test/iss-1");
  const { starts, connect } = await connected(source);
  await connect();
  expect(await starts.start("workspace", { source: NAME, target: "FAKE-1" }, PAWS)).toMatchObject({
    id: "session-1",
    url: null,
  });
});

test("a tracker that can't take what a person entered says what it takes", async () => {
  const source = createFakeIssueSource();
  const started = starting(source);
  const { starts, connect } = await connected(source);
  await connect();
  expect(
    await starts.start("workspace", { source: NAME, target: "FAKE-1#comment-1" }, PAWS),
  ).toEqual({ refused: "Enter an issue key like FAKE-1. Comments can't start work." });
  expect(started).toEqual([]);
});

test("a tracker that was disconnected while the panel was open refuses with that reason", async () => {
  const source = createFakeIssueSource();
  const started = starting(source);
  const { host, starts, connect } = await connected(source);
  await connect();
  expect(await starts.trackers("workspace")).toHaveLength(1);
  await host.disconnect("workspace", NAME);
  expect(await starts.start("workspace", { source: NAME, target: "FAKE-1" }, PAWS)).toEqual({
    refused: "Fake source is not connected. Connect it in Settings, then try again.",
  });
  expect(started).toEqual([]);
});
