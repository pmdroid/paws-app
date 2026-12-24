import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../src/db";
import { ISSUE_SOURCES_PATH } from "../src/issue-sources";
import { createFakeIssueSource, type IssueSource } from "../src/plugins";
import { sessionPageActs } from "../src/session-mirror";
import { createSourceWiring } from "../src/source-wiring";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { waitFor } from "./wait-for";

const NAME = "fake-source";
const CALLBACK = `https://paws.example.test${ISSUE_SOURCES_PATH}/${NAME}/callback`;

let home: string;
let store: { db: Db; close(): Promise<void> };
let wiring: Awaited<ReturnType<typeof createSourceWiring>> | null;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paws-source-wiring-"));
  store = await tempStore();
  wiring = null;
});

afterEach(async () => {
  await wiring?.issueSources?.stop();
  await wiring?.issueIntake?.stop();
  await wiring?.sessionMirror.stop();
  await store.close();
  await rm(home, { recursive: true, force: true });
});

async function wire(issueSources?: readonly IssueSource[]) {
  wiring = await createSourceWiring({
    store: store.db,
    paths: { home, secretsDir: join(home, "secrets") },
    env: {},
    publicUrl: "https://paws.example.test/",
    runsJobs: true,
    acts: sessionPageActs({
      db: store.db,
      send: () => null,
      submit: () => null,
      stop: () => null,
    }),
    issueSources,
    linearWebhooks: false,
    linearClient: async () => ({ clientId: null, clientSecret: null }),
  });
  return wiring;
}

test("a connected source starts one work item through its webhook", async () => {
  await seed(store.db, (q) =>
    q.orm
      .insert(q.t.workspace)
      .values({ id: "workspace", linearOrganizationId: "org-1", name: "One", createdAt: 1 }),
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
  const source = createFakeIssueSource();
  const { issueIntake, issueSources, intakeWebhooks } = await wire([source]);
  if (!issueIntake || !issueSources || !intakeWebhooks) throw new Error("Expected the wiring.");
  await issueSources.start();
  issueIntake.start();

  expect((await issueSources.saveSettings("workspace", NAME, { site: "acme" })).ok).toBe(true);
  source.grants.set("code", {
    account: { id: "acct", name: "Acme" },
    actor: { id: "actor-admin" },
    webhookSecret: "install-secret",
  });
  const started = await issueSources.connect("workspace", NAME, {
    userId: "admin",
    callbackUrl: CALLBACK,
  });
  if (!started.ok || started.kind !== "redirect") throw new Error("Expected a redirect.");
  const state = new URL(started.url).searchParams.get("state")!;
  expect(
    await issueSources.callback(NAME, {
      query: { state, code: "code" },
      callbackUrl: CALLBACK,
      userId: "admin",
    }),
  ).toEqual({ ok: true, workspaceId: "workspace", source: NAME });

  const remote = source.remote(NAME);
  remote.addIssue({ externalId: "iss-1", key: "FAKE-1", title: "Do it" });
  remote.users.set("actor-admin", {
    id: "actor-admin",
    name: "Admin",
    email: "admin@example.test",
  });
  const event = remote.record({
    externalId: "iss-1",
    event: "start_requested",
    actorId: "actor-admin",
  });
  const send = () => intakeWebhooks.handleWebhook(NAME, remote.deliver([event]).request);
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(200);

  const items = () =>
    store.db.run((q) => q.all(q.orm.select({ key: q.t.workItem.issueKey }).from(q.t.workItem)));
  await waitFor(async () => (await items()).length > 0);
  await issueIntake.stop();
  expect(await items()).toEqual([{ key: "FAKE-1" }]);
});

test("with the plugin system off, nothing is built for issue sources", async () => {
  const { issueIntake, intakeWebhooks, issueSources, linearPath } = await wire();
  expect(issueIntake).toBeNull();
  expect(intakeWebhooks).toBeNull();
  expect(issueSources).toBeNull();
  expect(linearPath).toBeUndefined();
});
