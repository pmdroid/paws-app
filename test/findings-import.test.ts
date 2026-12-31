import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql, type SQL } from "drizzle-orm";
import { reviewFindingKey } from "../src/core";
import { handleFindingsRequest } from "../src/dashboard";
import {
  claimReviewFindingIssueSteps,
  findingGroupingEnabledSteps,
  findingsMovedSteps,
  listOutbox,
  listReviewFindings,
  markReviewFindingFiled,
  recordReviewFindings,
  saveReviewFindingIssueSteps,
  setReviewFindingStatus,
  type Db,
} from "../src/db";
import { startInstalledPlugins } from "../src/plugin-packages";
import { createPluginPageRoute } from "../src/plugin-pages";
import { createOwnExtensions } from "../src/extensions/own";
import { installPackagedPlugin, storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { rowsOf, seedWork } from "./plugin-rows-fixture";

const NAME = "@pmdroid/paws-plugin-findings";
const AT = 1_000;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const keyOf = (text: string, repository = "acme/app") =>
  reviewFindingKey({ repository, location: `src/${text}.ts:3-4`, text });
const rowKey = (text: string, repository?: string) =>
  `api:${Bun.SHA256.hash(keyOf(text, repository), "hex")}`;

async function found(db: Db, itemId: string, texts: string[], more: object = {}) {
  await recordReviewFindings(db, {
    ...{ itemId, repository: "acme/app", head: "a".repeat(40), seenAt: AT, reviewed: [] },
    findings: texts.map((text) => ({
      ...{ review: "api", severity: "P2", location: `src/${text}.ts:3-4`, text },
      ...{ bugClass: "logic", why: "pre-existing" },
    })),
    ...more,
  } as Parameters<typeof recordReviewFindings>[1]);
}
const pressed = (db: Db, text: string, itemId: string, issue?: string) =>
  db.transaction(function* (q) {
    const key = Bun.SHA256.hash(text, "hex");
    const finding = { repository: "acme/app", location: `src/${text}.ts:3-4`, text };
    yield* claimReviewFindingIssueSteps(q, { key, finding, itemId, by: "admin", now: AT });
    if (!issue) return;
    yield* saveReviewFindingIssueSteps(q, {
      ...{ key, itemId, repository: "acme/app", path: `src/${text}.ts`, lines: "3-4" },
      ...{ sourceKind: "review", sourceRef: "api", filedBy: "admin", filedAt: AT },
      ...{ identifier: issue, url: `https://issues.example.test/${issue}` },
    });
  });

/* Why: Paws' own list with a finding in every state, in two workspaces. */
async function setup() {
  const { db, close } = await tempStore();
  const folder = mkdtempSync(join(tmpdir(), "paws-findings-import-"));
  cleanups.push(close, () => rmSync(folder, { recursive: true, force: true }));
  await seedWork(db);
  const texts = ["open", "dismissed", "filed", "gone", "half", "pressed", "both"];
  await found(db, "one", texts);
  await found(db, "two", ["open"], { seenAt: AT + 1 });
  await found(db, "else", ["both"], { seenAt: AT + 2 });
  await found(db, "web", ["web"], { repository: "acme/web" });
  const old = await listReviewFindings(db);
  const idOf = (text: string) => old.find((finding) => finding.text === text)!.id;
  await setReviewFindingStatus(db, {
    ...{ id: idOf("dismissed"), status: "dismissed", reason: "On purpose.", by: "Ada", now: AT },
  });
  await markReviewFindingFiled(db, { key: keyOf("filed"), issue: "APP-1", by: "Ada", now: AT });
  await seed(db, (q) =>
    q.orm
      .update(q.t.reviewFinding)
      .set({ status: "gone" })
      .where(eq(q.t.reviewFinding.id, idOf("gone"))),
  );
  await pressed(db, "half", "one");
  await pressed(db, "pressed", "one", "APP-2");
  await pressed(db, "both", "one", "APP-3");
  const start = () => startInstalledPlugins({ store: db, folder, off: false });
  const rows = async () =>
    (await rowsOf(db, "findings")).map(({ workspaceId, scope, rowKey: key, value, ...row }) => ({
      ...{ workspaceId, scope, key, imported: row.imported },
      value: value as Record<string, unknown>,
    }));
  const links = () => db.run((q) => q.all(q.orm.select().from(q.t.pluginRowItem)));
  return { db, start, rows, links, idOf };
}

test("the plugin starts with every old finding, its decision and its work", async () => {
  const { db, start, rows, links } = await setup();
  await installPackagedPlugin(db, "findings");
  const before = await listOutbox(db);
  const issues = await db.run((q) => q.all(q.orm.select().from(q.t.reviewFindingIssue)));
  const installed = await start();
  expect(installed.ownExtensions!.map(({ package: name }) => name)).toEqual([NAME]);

  const moved = await rows();
  const byKey = new Map(moved.map((row) => [`${row.workspaceId} ${row.key}`, row]));
  const states = Object.fromEntries(
    ["open", "dismissed", "filed", "gone", "half", "pressed", "both"].map((text) => {
      const { status, because, issue, issueUrl } = byKey.get(`w ${rowKey(text)}`)!.value;
      return [text, [status, because, issue, issueUrl].filter((part) => part !== undefined)];
    }),
  );
  expect(states).toEqual({
    open: ["open"],
    dismissed: ["dismissed", "On purpose."],
    filed: ["filed", "APP-1"],
    gone: ["gone"],
    half: ["unclear"],
    pressed: ["filed", "APP-2", "https://issues.example.test/APP-2"],
    both: ["filed", "APP-3", "https://issues.example.test/APP-3"],
  });
  expect(moved).toHaveLength(9);
  expect(moved.every(({ imported }) => imported === 1)).toBe(true);
  expect(byKey.get(`w ${rowKey("open")}`)).toMatchObject({
    scope: "acme/app",
    value: {
      ...{ explanation: "open", severity: "P2", location: "src/open.ts:3-4", review: "api" },
      ...{ reason: "pre-existing", seen: AT + 1 },
    },
  });
  expect(byKey.get(`w ${rowKey("web", "acme/web")}`)!.scope).toBe("acme/web");
  // Security: The other workspace doesn't learn the name of an issue that isn't its own.
  const other = byKey.get(`other ${rowKey("both")}`)!.value;
  expect(other).toMatchObject({ status: "filed" });
  expect(other).not.toHaveProperty("issue");
  expect((await links()).map(({ itemId }) => itemId).sort()).toEqual(
    ["else", ...Array(7).fill("one"), "two", "web"].sort(),
  );

  expect(await listOutbox(db)).toEqual(before);
  expect(await db.run((q) => q.all(q.orm.select().from(q.t.reviewFindingIssue)))).toEqual(issues);
  await start();
  expect(await rows()).toEqual(moved);
});

test("a person sees only the moved findings of work that they may see", async () => {
  const { db, start } = await setup();
  await installPackagedPlugin(db, "findings");
  const { ownExtensions } = await start();
  const route = createPluginPageRoute({
    ...{ store: db, extensions: createOwnExtensions(db, "unused", () => ownExtensions!) },
    starts: () => new Map(),
  });
  const seen = async (items: string[]) => {
    const request = new Request("https://paws.example.test/api/plugin-pages/findings");
    const principal = { workspaceId: "w", userId: "admin", role: "admin" } as const;
    const sessionIds = items.map((id) => `item:${id}`);
    const response = (await route(request, { principal, sessionIds }))!;
    return ((await response.json()) as { rows: unknown[] }).rows.length;
  };
  expect(await seen(["one", "two", "web"])).toBe(8);
  expect(await seen(["web"])).toBe(1);
  expect(await seen(["else"])).toBe(0);
});

test("Paws' own list takes no more changes once the plugin has it", async () => {
  const { db, start, idOf } = await setup();
  expect(await db.run((q) => findingGroupingEnabledSteps(q, "w"))).toBe(true);
  await installPackagedPlugin(db, "findings");
  await start();
  const before = await listReviewFindings(db);
  await found(db, "one", ["new", "open"], { seenAt: AT + 9 });
  expect(await listReviewFindings(db)).toEqual(before);
  expect(await db.run((q) => findingGroupingEnabledSteps(q, "w"))).toBe(false);
  const response = await handleFindingsRequest(
    new Request("https://paws.example.test/api/findings", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://paws.example.test" },
      body: JSON.stringify({ action: "dismiss", id: idOf("open"), reason: "Late" }),
    }),
    {
      store: db,
      principal: { workspaceId: "w", userId: "admin", role: "admin" },
      sessionIds: ["item:one", "item:two"],
    } as never,
  );
  expect(response!.status).toBe(409);
  expect(await listReviewFindings(db)).toEqual(before);
});

test("a finding that the plugin already has takes over what people decided, and keeps its newer facts", async () => {
  const { db, start, rows, links } = await setup();
  await installPackagedPlugin(db, "findings");
  const facts = { explanation: "Newer", severity: "P1", location: "src/a.ts:9", review: "api" };
  const plugin = { package: NAME, plugin: "findings", collection: "findings" };
  const has = (text: string, status: string) =>
    seed(db, (q) =>
      q.orm.insert(q.t.pluginRow).values({
        ...{ ...plugin, workspaceId: "w", scope: "acme/app", rowKey: rowKey(text), version: 1 },
        value: { ...facts, reason: "pre-existing", seen: AT + 50, status },
        ...{ addedHash: "x", createdAt: 1, updatedAt: 1 },
      }),
    );
  await has("dismissed", "open");
  await has("gone", "open");
  await has("pressed", "dismissed");
  await start();
  const valueOf = async (text: string) =>
    (await rows()).find(({ workspaceId, key }) => workspaceId === "w" && key === rowKey(text))!
      .value;
  expect(await valueOf("dismissed")).toMatchObject({
    ...{ ...facts, seen: AT + 50, status: "dismissed", because: "On purpose." },
  });
  expect(await valueOf("gone")).toMatchObject({ ...facts, status: "open" });
  expect(await valueOf("pressed")).toMatchObject({ ...facts, status: "dismissed" });
  expect(await rows()).toHaveLength(9);
  expect(await links()).toHaveLength(10);
});

test("a finding that can't be moved or comes out different stops the plugin, and the next start moves all", async () => {
  const { db, start, rows } = await setup();
  let at = 0;
  const fails = async (status: object, says: string) => {
    const fields = [
      ...["explanation", "severity", "location", "review", "reason", "seen"],
      ...["because", "issue", "issueUrl"],
    ];
    const properties = { ...Object.fromEntries(fields.map((field) => [field, {}])), status };
    const schema = { type: "object", additionalProperties: false, properties };
    const code = `export default () => ({ data: [{ name: "findings", version: 1, schema: ${JSON.stringify(schema)} }],
      definition: { kind: "extension", name: "findings", apiVersion: 1, implementationVersion: "0.0.${++at}", needs: ["data"] } });`;
    const manifest = {
      ...{ format: 1, package: NAME, version: `0.0.${at}`, kind: "extension", id: "findings" },
      ...{ label: "Findings", apiVersion: 1, needs: ["data"], entry: "plugin.js" },
      ...{ data: [{ name: "findings", version: 1, schema }], sha256: Bun.SHA256.hash(code, "hex") },
    };
    await storePlugin(db, manifest, new TextEncoder().encode(code), at);
    const failed = (await start()).starts.get(NAME)![0]!.problem;
    expect(failed).toContain("old findings can't be moved, so nothing was changed.");
    expect(failed).toContain(says);
    expect(await rows()).toEqual([]);
    expect(await db.run(findingsMovedSteps)).toBe(false);
  };
  await fails({ const: "open" }, "src/gone.ts (gone)");
  const change = (statement: SQL) => seed(db, (q) => q.orm.execute(statement));
  await change(
    sql`CREATE FUNCTION reopen() RETURNS trigger AS $$ BEGIN NEW.value = jsonb_set(NEW.value::jsonb, '{status}', '"open"'); RETURN NEW; END $$ LANGUAGE plpgsql`,
  );
  await change(
    sql`CREATE TRIGGER reopen BEFORE INSERT ON plugin_row FOR EACH ROW WHEN (NEW.value::jsonb->>'status' = 'gone') EXECUTE FUNCTION reopen()`,
  );
  await fails({}, ": gone, now open");
  await change(sql`DROP TRIGGER reopen ON plugin_row`);
  await found(db, "one", ["later"]);

  await installPackagedPlugin(db, "findings", 9);
  await start();
  expect(await db.run(findingsMovedSteps)).toBe(true);
  expect(await rows()).toHaveLength(10);
});
