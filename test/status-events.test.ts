import { afterEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extensionFailureSteps,
  listOutbox,
  OutboxDispatcher,
  setWorkspacePluginSwitchSteps,
} from "../src/db";
import { createExtensions } from "../src/extensions";
import { sharesOf } from "../src/extensions/status-events";
import { readPluginSettingsSteps } from "../src/plugin-settings";
import { createOutsideStatuses, createStatusLook } from "../src/outside-status";
import type { InstalledExtension } from "../src/plugin-packages";
import type { Extension, Paws, StatusChanged } from "../src/plugins";
import { ownWords } from "../src/workflows";
import { installExtension, repositoryFile } from "./extension-site";
import board, { type Switch } from "./fixtures/plugin-board/src/index";
import { flowFile, issueWorld, labelled, REPOSITORY, workOn } from "./issue-flow-world";
import { pluginFixture } from "./plugin-admin-fixture";
import { savePluginValues, workspaceSettings } from "./plugin-values";

const MINUTE = 60_000;
const ALL: readonly Switch[] = ["share_workflow_words", "share_issue_keys", "share_issue_titles"];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const FILE = flowFile("ask-first").replace(
  "use: paws/decision",
  "title: Ask the Vault team\n    use: paws/decision",
);

/* Why: Work that waits for a person, and plugins that listen to its status. */
async function site(plugins: readonly Extension[], chosen = plugins) {
  const world = await issueWorld({ "ask-first.yaml": FILE });
  const { db, clock } = world;
  const dir = mkdtempSync(join(tmpdir(), "paws-status-events-"));
  cleanups.push(world.end, () => rmSync(dir, { recursive: true, force: true }));
  const got: { to: string; event: StatusChanged; again: () => Promise<unknown> }[] = [];
  const running: InstalledExtension[] = [];
  for (const plugin of plugins) {
    const listener = plugin.on!["status.changed"]!;
    const to = plugin.definition.name;
    const heard = async (...call: Parameters<typeof listener>) => {
      got.push({ to, event: call[1], again: () => listener(...call) });
      return listener(...call);
    };
    running.push(await installExtension(db, { ...plugin, on: { "status.changed": heard } }));
  }
  const now = () => clock.now();
  const statuses = createOutsideStatuses({ words: ownWords, codeHost: "GitHub" });
  const names = chosen.map(({ definition }) => definition.name);
  const extensions = createExtensions(db, dir, [], () => running, undefined, undefined, undefined, {
    ...{ statuses, now, read: async () => repositoryFile(names) },
    link: (itemId) => `https://paws.test/issues/${itemId}`,
  });
  const look = createStatusLook({ db, statuses, now, places: extensions.statusPlaces });
  const dispatcher = new OutboxDispatcher(db, { now, mono: now });
  dispatcher.setTargetHandler("extension", extensions.deliverEvent);
  await world.hand("A-1", labelled("A-1", "ask first"));
  await world.settle();
  const { id } = await world.itemOf("A-1");
  return {
    ...{ world, db, got, id, extensions, running },
    /* Invariant: One look at all work and one round of deliveries. Answers what the plugins got in it. */
    async tell(after = 0) {
      const before = got.length;
      clock.advance(after);
      await look.all();
      await dispatcher.tick();
      await dispatcher.idle();
      return got.slice(before).map(({ to, event }) => ({ to, ...event }));
    },
    turn: (values: Partial<Record<Switch, boolean>>, plugin = plugins[0]!) =>
      savePluginValues(db, plugin.definition, "workspace", values),
    rows: async () => (await listOutbox(db)).filter(({ target }) => target === "extension"),
  };
}

test("each switch lets one part into the events of one plugin, and nothing else does", async () => {
  const first = board("first", ALL);
  const second = board("second", ["share_issue_keys"]);
  const { tell, turn, id, rows } = await site([first, second]);
  const said = (await tell()).sort((a, b) => a.to.localeCompare(b.to));
  const plain = {
    ...{ repository: REPOSITORY, itemId: id, link: `https://paws.test/issues/${id}` },
    issue: { key: null, title: null },
    status: {
      ...{ means: "person", code: "decision", line: "Waiting for a decision" },
      ...{ outcome: null, step: "1", who: "starter", until: null },
      steps: [{ id: "1", title: "Ask a person", means: "person" }, {}, {}, {}, {}],
    },
  };
  expect(said).toMatchObject([
    { to: "first", ...plain },
    { to: "second", ...plain },
  ]);
  /* Security: The row that waits holds no text, and nothing of the work but its id. */
  expect((await rows())[0]!.payload).toEqual({
    ...{ package: "@acme/first", plugin: "first", itemId: id, workspaceId: "workspace" },
  });
  expect(await tell(MINUTE)).toEqual([]);

  const off = { share_workflow_words: false, share_issue_keys: false, share_issue_titles: false };
  const partsWith = async (on: Partial<Record<Switch, boolean>>) => {
    await turn({ ...off, ...on });
    const [event, ...rest] = await tell(3 * MINUTE);
    expect(rest).toEqual([]);
    expect(event!.to).toBe("first");
    return [event!.issue.key, event!.issue.title, event!.status.steps[0]!.title];
  };
  expect(await partsWith({ share_issue_keys: true })).toEqual(["A-1", null, "Ask a person"]);
  expect(await partsWith({ share_issue_titles: true })).toEqual([null, "Sort A-1", "Ask a person"]);
  const words = [null, null, "Ask the Vault team"];
  expect(await partsWith({ share_workflow_words: true })).toEqual(words);
  const all = Object.fromEntries(ALL.map((name) => [name, true]));
  expect(await partsWith(all)).toEqual(["A-1", "Sort A-1", "Ask the Vault team"]);
  await turn({ share_issue_keys: true }, second);
  expect(await tell(3 * MINUTE)).toMatchObject([
    { to: "second", issue: { key: "A-1", title: null }, status: plain.status },
  ]);
  expect(await partsWith({})).toEqual([null, null, "Ask a person"]);
});

test("a plugin gets no part without declaring its switch, and no default of its own turns one on", () => {
  const none = { workflowWords: false, issueKeys: false, issueTitles: false };
  const on = Object.fromEntries(ALL.map((name) => [name, true]));
  const { definition } = board("one", ["share_issue_keys"]);
  expect(sharesOf(definition, on)).toEqual({ ...none, issueKeys: true });
  expect(sharesOf(definition, { share_issue_keys: "true" })).toEqual(none);
  const eager = { ...workspaceSettings({ share_issue_keys: { type: "boolean" } }), defaults: on };
  expect(sharesOf({ ...definition, settings: eager }, {})).toEqual(none);
  const { settings: _, ...bare } = definition;
  expect(sharesOf(bare, on)).toEqual(none);
});

test("only an admin changes a switch", async () => {
  const { definition } = board("first", ALL);
  const pages = await pluginFixture(undefined, undefined, [{ definition }]);
  cleanups.push(pages.close);
  const save = async (path: string, name: "id" | "pluginId", values: object, member: boolean) => {
    const { status } = await fetch(`${pages.origin}${path}`, {
      method: "PUT",
      headers: {
        ...{ origin: pages.origin, "content-type": "application/json" },
        cookie: member ? pages.cookie : pages.adminCookie,
        "x-paws-csrf": member ? pages.csrfToken : pages.adminCsrfToken,
      },
      body: JSON.stringify({ [name]: "extension:first", expectedRevision: 0, values }),
    });
    return status;
  };
  const saved = async () => {
    const owner = { workspaceId: "workspace", definition };
    return sharesOf(
      definition,
      (await pages.db.run((q) => readPluginSettingsSteps(q, owner))).values,
    );
  };
  const on = Object.fromEntries(ALL.map((name) => [name, true]));
  expect(await save("/api/settings/plugins", "id", on, true)).toBe(403);
  /* Why: The way for personal values takes none for a plugin with settings of the workspace. */
  expect(await save("/api/settings/plugins/values", "pluginId", on, true)).toBe(400);
  expect(await saved()).toEqual({ workflowWords: false, issueKeys: false, issueTitles: false });
  expect(await save("/api/settings/plugins", "id", on, false)).toBe(200);
  expect(await saved()).toEqual({ workflowWords: true, issueKeys: true, issueTitles: true });
}, 30_000);

test("no event holds a person's name, a raw error, a detail or a button", async () => {
  const plugin = board("first", ALL);
  const { tell, turn, world, db, got } = await site([plugin]);
  await turn(Object.fromEntries(ALL.map((name) => [name, true])));
  await tell();
  await world.decide("A-1", "go");
  await world.settle();
  await tell(MINUTE);
  await db.transaction((q) =>
    q.exec(
      q.orm
        .update(q.t.workflowStep)
        .set({ state: "failed", reason: "403 at vault-7 for ada@example.test" })
        .where(eq(q.t.workflowStep.name, "implement")),
    ),
  );
  expect((await tell(MINUTE))[0]!.status).toMatchObject({ means: "failed" });
  expect(got.length).toBeGreaterThan(2);
  const sent = JSON.stringify(got.map(({ event }) => event));
  expect(sent).not.toMatch(/403|vault-7|\bada\b|"bo"|"detail"|"act"|"href"|"facts"/);
});

test("a plugin that the repository didn't choose gets nothing", async () => {
  const chosen = board("first", ALL);
  const { tell, rows } = await site([chosen, board("other", ALL)], [chosen]);
  expect((await tell()).map(({ to }) => to)).toEqual(["first"]);
  await tell(20 * MINUTE);
  const plugins = (await rows()).map(({ payload }) => (payload as { plugin: string }).plugin);
  expect(plugins).toEqual(["first"]);
});

test("a plugin that is off gets nothing, and once it is on again the newest status", async () => {
  const { tell, world, db, got } = await site([board("first", ALL)]);
  await tell();
  const admin = { workspaceId: "workspace", userId: "ada" };
  let revision = 0;
  const toggle = async (enabled: boolean) => {
    const input = { id: "extension:first", enabled, expectedRevision: revision++ };
    const saved = await db.transaction((q) => setWorkspacePluginSwitchSteps(q, admin, input, 1));
    expect(saved).not.toHaveProperty("error");
  };
  await toggle(false);
  await world.decide("A-1", "go");
  await world.settle();
  expect(await tell(MINUTE)).toEqual([]);
  const work = await workOn(world, "A-1");
  await work.begin();
  expect(await tell(MINUTE)).toEqual([]);
  await toggle(true);
  const [newest, ...rest] = await tell(MINUTE);
  expect(rest).toEqual([]);
  expect(newest!.status).toMatchObject({ step: "2" });
  expect(newest!.sequence).toBeGreaterThan(got[0]!.event.sequence);
});

test("an event that comes late changes nothing, so the plugin ends with the newest status", async () => {
  const { tell, turn, world, got, id, extensions, running } = await site([board("first", ALL)]);
  await turn({ share_issue_keys: true });
  await tell();
  await world.decide("A-1", "go");
  await world.settle();
  await tell(MINUTE);
  const [old, newest] = got;
  expect(got).toHaveLength(2);
  expect(newest!.event.sequence).toBeGreaterThan(old!.event.sequence);
  await old!.again();
  const { data } = extensions.own.pawsOf(
    running[0]!,
    {
      ...{ workspaceId: "workspace", place: { repository: REPOSITORY }, values: {} },
      signal: new AbortController().signal,
    },
    [],
  ) as Paws<["data"]>;
  const card = await data.get(running[0]!.extension.data![0]!, id);
  expect(card!.value).toEqual({
    ...{ sequence: newest!.event.sequence, text: `A-1: ${newest!.event.status.line}` },
  });
});

test("a status that failed comes again with the newest words, and never two at a time", async () => {
  const plugin = board("first", ALL);
  let breaks = true;
  let most = 0;
  let inside = 0;
  const listener = plugin.on!["status.changed"]!;
  const shaky: typeof listener = async (...call) => {
    most = Math.max(most, ++inside);
    try {
      if (breaks) throw new Error("The chat is down for vault-7");
      return await listener(...call);
    } finally {
      inside -= 1;
    }
  };
  const { tell, world, db, got, rows } = await site([
    { ...plugin, on: { "status.changed": shaky } },
  ]);
  await tell();
  expect(
    await db.run((q) =>
      extensionFailureSteps(q, { workspaceId: "workspace", package: "@acme/first" }),
    ),
  ).toMatchObject({ event: "status.changed", again: true, reason: "The chat is down for vault-7" });
  await world.decide("A-1", "go");
  await world.settle();
  expect(await tell(MINUTE)).toEqual([]);
  expect((await rows()).map(({ status }) => status)).toEqual(["pending"]);
  breaks = false;
  const [next] = await tell(10 * MINUTE);
  expect(next!.status).toMatchObject({ step: "2" });
  expect(next!.sequence).toBeGreaterThan(got[0]!.event.sequence);
  expect((await rows()).map(({ status }) => status)).toEqual(["sent"]);
  expect(await tell(20 * MINUTE)).toEqual([]);
  expect(most).toBe(1);
});
