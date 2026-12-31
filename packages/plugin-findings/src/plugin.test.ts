import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { listOutbox, OutboxDispatcher, setPluginChangesSteps } from "../../../src/db";
import { createExtensions, type OwnEvent } from "../../../src/extensions";
import type { InstalledExtension } from "../../../src/plugin-packages";
import { partsOfExtension } from "../../../src/plugin-packages/extension-parts";
import { createPluginPageRoute } from "../../../src/plugin-pages";
import { createFakeIssueProvider } from "../../../src/plugins";
import { repositoryFile } from "../../../test/extension-site";
import { storePlugin } from "../../../test/packaged-plugin";
import { tempStore } from "../../../test/pglite";
import { seed } from "../../../test/pglite-fixtures";
import { issueAsker, issueClock } from "../../../test/plugin-issue-fixture";
import { seedWork } from "../../../test/plugin-rows-fixture";
import { savePluginValues } from "../../../test/plugin-values";
import createPlugin from "./index";

type Row = { id: number; revision: number; values: Record<string, unknown> };
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const PACKAGE = "@pmdroid/paws-plugin-findings";
const START = Date.now();
const EXPLANATION = "The cache keeps old prices. Ask @team about ```it```.";
type Reviewed = OwnEvent<"review.completed">["data"];
type Found = Reviewed["findings"][number];
const found = (change: Partial<Found> = {}): Found => ({
  ...{ key: "k1", review: "API", severity: "P2", location: "src/cache.ts:12" },
  ...{ explanation: EXPLANATION, reason: "pre-existing" },
  ...change,
});

/* Why: Real rows, events, page and issue requests. Only the tracker is a fake one. */
async function setup({ tracked = ["one", "two"] } = {}) {
  const { db, close } = await tempStore();
  const dir = mkdtempSync(join(tmpdir(), "paws-findings-"));
  cleanups.push(close, () => rmSync(dir, { recursive: true, force: true }));
  await seedWork(db);
  const tracker = createFakeIssueProvider({ instance: "fake" });
  for (const id of tracked) {
    const externalId = `src-${id}`;
    tracker.addIssue({ externalId, key: id, title: id });
    const issue = {
      ...{ issueProvider: "fake", issueInstance: "fake", issueKey: id },
      issueExternalId: externalId,
      issueUrl: `https://issues.example.test/${id}`,
    };
    await seed(db, (q) => q.orm.update(q.t.workItem).set(issue).where(eq(q.t.workItem.id, id)));
  }
  const extension = createPlugin();
  const { definition } = extension;
  const installed: InstalledExtension = {
    ...{ package: PACKAGE, label: "Findings", build: "one", extension },
  };
  const manifest = {
    ...{ package: PACKAGE, version: "0.1.0", kind: "extension", id: "findings", sha256: "one" },
    ...{ label: "Findings", apiVersion: definition.apiVersion, needs: definition.needs },
    ...{ settings: definition.settings, ...partsOfExtension(extension) },
  };
  await storePlugin(db, manifest as never, new Uint8Array(1), 1);
  const clock = issueClock(START);
  const { create } = issueAsker(db, clock, () => tracker);
  const extensions = createExtensions(db, dir, [], () => [installed], create);

  let at = START;
  const dispatcher = new OutboxDispatcher(db, { now: () => at, mono: () => at });
  dispatcher.setTargetHandler("extension", extensions.deliverEvent);
  const deliver = async (after = 0) => {
    at += after;
    await dispatcher.tick();
    await dispatcher.idle();
    return (await listOutbox(db)).filter(({ target }) => target === "extension");
  };
  let sent = 0;
  const reviewed = async (
    findings: Found[],
    { itemId = "one", ...more }: Partial<Reviewed & { at: number }> = {},
  ) => {
    const { at: when = START, ...data } = more;
    const { saveSteps } = await extensions.reviewed("w", repositoryFile(["findings"]), {
      ...{ name: "review.completed", id: `event-${++sent}`, at: when },
      data: {
        ...{ itemId, repository: "acme/app", head: "a".repeat(40), findings, ...data },
      },
    });
    await db.transaction(saveSteps);
    return deliver();
  };

  const route = createPluginPageRoute({
    ...{ store: db, extensions: extensions.own, starts: () => new Map() },
  });
  const ask = async (path: string, sees: string[], body?: object) => {
    const request = new Request(`https://paws.example.test/api/plugin-pages/findings${path}`, {
      ...(body
        ? {
            ...{ method: "POST", headers: { "content-type": "application/json" } },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const principal = { workspaceId: "w", userId: "admin", role: "admin" } as const;
    const sessionIds = sees.map((id) => `item:${id}`);
    const response = (await route(request, { principal, sessionIds }))!;
    return (await response.json()) as ReturnType<typeof JSON.parse>;
  };
  const all = ["one", "two", "web"];
  // Why: The list has only the values of its columns, so each row is opened as a person would.
  const rows = async (sees = all) => {
    const listed: Row[] = (await ask("", sees)).rows;
    return Promise.all(listed.map(async ({ id }) => (await ask(`/rows/${id}`, sees)).row));
  };
  const press = async (row: { id: number; revision: number }, button: string, form = {}) => {
    const body = { id: crypto.randomUUID(), row: row.id, revision: row.revision, button, form };
    return (await ask("/press", all, body)).result;
  };
  const settings = (values: object) => savePluginValues(db, definition, "w", values as never);
  const allow = () =>
    db.transaction((q) =>
      setPluginChangesSteps(
        ...([q, { workspaceId: "w", userId: "admin" }] as const),
        ...([{ id: "extension:findings", changes: true, expectedRevision: 0 }, 1] as const),
      ),
    );
  const turn = () =>
    extensions.forRun({
      ...{ workspaceId: "w", itemId: "one", runId: "run", repository: "acme/app" },
      ...{ role: "implementer", checks: false, file: repositoryFile(["findings"]) },
      skillNames: async () => new Set<string>(),
    });
  return { db, tracker, clock, reviewed, deliver, rows, press, settings, allow, turn };
}

test("a finding that comes up again stays one row, linked to each work that has it", async () => {
  const { reviewed, rows, tracker } = await setup();
  await reviewed([found(), found({ key: "k2", severity: "P0", reason: "below failOn" })]);
  await reviewed([found()]);
  expect(await rows()).toHaveLength(2);
  expect(await rows(["one"])).toMatchObject([{ values: { status: "open" }, items: [{}] }, {}]);

  await reviewed([found({ severity: "P1" })], { itemId: "two", at: START + 10 });
  await reviewed([found({ severity: "P3" })], { itemId: "two", at: START + 5 });
  const again = (await rows()).find(({ values }: Row) => values.severity === "P1");
  expect(again).toMatchObject({ values: { severity: "P1", seen: START + 10 } });
  expect(again.items.map(({ key }: { key: string }) => key).sort()).toEqual(["one", "two"]);
  expect(tracker.createRequests).toEqual([]);
});
test("a person sees only findings of work that they may see", async () => {
  const { reviewed, rows } = await setup();
  await reviewed([found()], { itemId: "web", repository: "acme/web" });
  expect(await rows(["one", "two"])).toEqual([]);
  expect(await rows(["web"])).toHaveLength(1);
});

test("a dismissed finding keeps its reason when it comes up again, until somebody opens it", async () => {
  const { reviewed, rows, press } = await setup();
  await reviewed([found()]);
  const [old] = await rows();
  expect(old.buttons).toEqual(["file", "dismiss"]);
  await reviewed([found({ severity: "P1" })], { at: START + 1 });
  expect(await press(old, "dismiss", { because: "Old state" })).toMatchObject({ kind: "conflict" });

  const [now] = await rows();
  expect(await press(now, "dismiss", { because: "We drop the cache." })).toMatchObject({
    kind: "saved",
  });
  // Why: A review with no findings, or a cut one, says nothing about the ones from before.
  await reviewed([], { at: START + 2 });
  await reviewed([found({ severity: "P0" })], { at: START + 3 });
  const [dismissed] = await rows();
  expect(dismissed).toMatchObject({
    values: { status: "dismissed", because: "We drop the cache.", severity: "P0" },
    buttons: ["reopen"],
  });

  expect(await press(dismissed, "reopen")).toMatchObject({ kind: "saved" });
  const [open] = await rows();
  expect(open.values.status).toBe("open");
  expect(open.values).not.toHaveProperty("because");
});

test("at the tracker's daily limit the findings stay, and Paws doesn't send the review again", async () => {
  const { reviewed, rows, settings, tracker } = await setup();
  await settings({ file_issues: ["P2"] });
  await reviewed(Array.from({ length: 21 }, (_, at) => found({ key: `k${at}` })));
  expect(tracker.createdIssues.size).toBe(20);
  const [event] = await reviewed([]);
  expect(event).toMatchObject({ status: "dropped", attempts: 1 });
  expect((await rows()).filter(({ values }: Row) => values.status === "open")).toHaveLength(1);
});

test("one press files one issue, also when the tracker's answer gets lost", async () => {
  const { reviewed, rows, press, tracker } = await setup();
  tracker.afterCreate = () => {
    throw new Error("The connection broke.");
  };
  await reviewed([found()]);
  const [row] = await rows();
  expect(await press(row, "file")).toEqual({ kind: "done", message: "Filed as FAKE-NEW-1." });
  expect(tracker.createdIssues.size).toBe(1);
  expect(await press(row, "file")).toMatchObject({ kind: "conflict" });
  const [filed] = await rows();
  expect(filed).toMatchObject({
    values: { status: "filed", issue: "FAKE-NEW-1" },
    links: { issueUrl: "https://issues.example.test/FAKE-NEW-1" },
    buttons: [],
  });

  const { title, body } = tracker.createRequests[0]!;
  expect(title).toBe("The cache keeps old prices.");
  expect(body).toContain(`\`\`\`\`text\nsrc/cache.ts:12\n\n${EXPLANATION}\n\`\`\`\``);
  await reviewed([found()], { at: START + 1 });
  expect((await rows())[0].values.status).toBe("filed");
});

test("an issue that Paws can't find is unclear until a person looks and files it again", async () => {
  const { reviewed, rows, press, tracker } = await setup();
  tracker.failures.set("create", [new Error("lost")]);
  await reviewed([found()]);
  expect(await press((await rows())[0], "file")).toMatchObject({
    kind: "done",
    message: expect.stringContaining("Look in the tracker"),
  });
  const [unclear] = await rows();
  expect(unclear).toMatchObject({
    values: { status: "unclear" },
    buttons: ["again", "dismiss_unclear"],
  });
  expect(tracker.createdIssues.size).toBe(0);
  expect(await press(unclear, "again")).toEqual({ kind: "done", message: "Filed as FAKE-NEW-1." });
  expect((await rows())[0].values).toMatchObject({ status: "filed", issue: "FAKE-NEW-1" });
});

test("without a tracker the findings stay and the button says why it can't file", async () => {
  const { reviewed, rows, press } = await setup({ tracked: [] });
  await reviewed([found()]);
  const [row] = await rows();
  expect(await press(row, "file")).toMatchObject({ kind: "refused" });
  expect(await rows()).toEqual([row]);
});

test("Paws files issues itself only for the severities that the admin chose, once each", async () => {
  const { reviewed, deliver, rows, settings, tracker } = await setup();
  await reviewed([found()]);
  expect(tracker.createRequests).toEqual([]);

  await settings({ file_issues: ["P0", "P2"] });
  tracker.failures.set("create", [new Error("lost"), new Error("lost"), new Error("lost")]);
  const two = [found({ key: "k2", severity: "P0" }), found({ key: "k3", severity: "P1" })];
  await reviewed(two);
  await deliver(60_000);
  const byKey = async () =>
    Object.fromEntries((await rows()).map(({ values }: Row) => [values.severity, values.status]));
  expect(await byKey()).toEqual({ P0: "unclear", P1: "open", P2: "open" });

  await reviewed([found(), ...two], { at: START + 1 });
  expect(await byKey()).toEqual({ P0: "unclear", P1: "open", P2: "filed" });
  await reviewed([found(), ...two], { itemId: "two", at: START + 2 });
  expect(tracker.createdIssues.size).toBe(1);
});

test("a finding from before the plugin that was gone is open again when a review finds it", async () => {
  const { db, reviewed, rows } = await setup();
  await reviewed([found(), found({ key: "k2", severity: "P0" })]);
  const old = async (severity: string, more: object) => {
    const { id, values } = (await rows()).find((row: Row) => row.values.severity === severity);
    const value = { ...values, status: "gone", ...more };
    await seed(db, (q) =>
      q.orm.update(q.t.pluginRow).set({ value }).where(eq(q.t.pluginRow.id, id)),
    );
  };
  await old("P2", {});
  await old("P0", { issue: "APP-1" });
  await reviewed([found()], { itemId: "two" });
  expect((await rows()).map(({ values }: Row) => values.status)).toEqual(["gone", "gone"]);
  expect((await rows())[0].buttons).toEqual([]);
  await reviewed([found(), found({ key: "k2", severity: "P0" })], { at: START + 1 });
  const now = (await rows()).map(({ values }: Row) => [values.severity, values.status]);
  expect(Object.fromEntries(now)).toEqual({ P2: "open", P0: "filed" });
});

test("the building agent files what it notices only after the admin allows changes", async () => {
  const { allow, turn, rows, tracker } = await setup();
  const before = await turn();
  expect(before.hostTools?.definitions ?? []).toEqual([]);
  await allow();
  const { hostTools, pluginSkills } = await turn();
  expect(pluginSkills?.map(({ name }) => name)).toEqual(["findings-file-findings"]);
  const args = { location: "src/a.ts:1", explanation: EXPLANATION, severity: "P3" };
  expect(await hostTools!.call("findings__file_issue", args)).toEqual({
    text: "Filed FAKE-NEW-1: https://issues.example.test/FAKE-NEW-1",
    isError: false,
  });
  await hostTools!.call("findings__file_issue", args);
  expect(tracker.createdIssues.size).toBe(1);
  expect(await rows()).toMatchObject([
    { values: { status: "filed", review: "Agent", reason: "noticed" }, items: [{}] },
  ]);
});
