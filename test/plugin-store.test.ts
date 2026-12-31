import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../src/db";
import { createOwnExtensions } from "../src/extensions/own";
import { startInstalledPlugins } from "../src/plugin-packages";
import { collection, extension, type DataPart } from "../src/plugins/api";
import { storePlugin } from "./packaged-plugin";
import { tempStore } from "./pglite";
import { seed } from "./pglite-fixtures";
import { dataFor, fillRows, rowsOf, seedWork } from "./plugin-rows-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(): Promise<Db> {
  const { db, close } = await tempStore();
  cleanups.push(close);
  await seedWork(db);
  return db;
}

const Finding = z.strictObject({
  title: z.string().min(1).max(200),
  status: z.enum(["open", "dismissed"]),
  reason: z.string().max(100_000).optional(),
});
const findings = collection({ name: "findings", version: 1, value: Finding });
const open = (title: string) => ({ title, status: "open" }) as const;
const rowIn = (saved: Awaited<ReturnType<DataPart["add"]>>) => {
  if (!("row" in saved)) throw new Error(`No row: ${saved.reason}`);
  return saved.row;
};

test("two servers changing one row: one saves, the other gets the newer row", async () => {
  const db = await fixture();
  const at = await dataFor(db, [findings]);
  const [here, there] = [at(), at()];
  const { revision } = rowIn(await here.add(findings, "a", open("A"), "one"));
  const answers = await Promise.all([
    here.change(findings, "a", revision, { status: "dismissed" }, "two"),
    there.change(findings, "a", revision, { title: "B" }),
  ]);
  expect(answers.map(({ kind }) => kind).toSorted()).toEqual(["changed", "saved"]);
  const [saved, changed] = answers.toSorted((a, b) => b.kind.localeCompare(a.kind)).map(rowIn);
  expect(changed).toEqual(saved!);
  expect(await here.get(findings, "a")).toEqual(saved as never);
  expect(await there.remove(findings, "a", revision)).toMatchObject({ kind: "changed" });
  expect(await there.remove(findings, "a", revision + 1)).toEqual({ kind: "removed" });
  expect(await there.remove(findings, "a", revision + 1)).toEqual({ kind: "removed" });
  expect(await there.change(findings, "a", revision, {})).toMatchObject({ kind: "missing" });
});

test("a repeated add gives the first row, and other content is a conflict", async () => {
  const db = await fixture();
  const data = (await dataFor(db, [findings]))();
  const first = rowIn(await data.add(findings, "a", open("A")));
  expect(first).toMatchObject({ revision: 1, repository: "acme/app", itemIds: [] });
  const swapped = { status: "open", title: "A" } as const;
  expect(await data.add(findings, "a", swapped, "one")).toEqual({
    kind: "exists",
    row: { ...first, itemIds: ["one"] } as never,
  });
  await data.change(findings, "a", 1, { status: "dismissed", reason: "Known" });
  // Why: Later changes don't matter. What was added first counts.
  expect(await data.add(findings, "a", open("A"), "two")).toMatchObject({
    kind: "exists",
    row: { value: { status: "dismissed" }, itemIds: ["one", "two"] },
  });
  expect(await data.add(findings, "a", open("B"))).toMatchObject({ kind: "conflict" });
  expect(await rowsOf(db, "findings")).toHaveLength(1);
  const together = await Promise.all(
    ["C", "C"].map((title) => data.add(findings, "c", open(title))),
  );
  expect(together.map(({ kind }) => kind).toSorted()).toEqual(["exists", "saved"]);
});

test("pages give 250 rows once each, also while new ones arrive", async () => {
  const db = await fixture();
  const data = (await dataFor(db, [findings]))();
  for (let at = 0; at < 250; at++)
    await data.add(findings, `row-${at}`, { title: "T", status: at % 5 ? "open" : "dismissed" });
  const seen: string[] = [];
  let after: string | undefined;
  for (let page = 0; ; page++) {
    const { rows, next } = await data.list(
      findings,
      {},
      { ...(after ? { after } : {}), limit: 500 },
    );
    expect(rows.length).toBeLessThanOrEqual(100);
    seen.push(...rows.map(({ key }) => key));
    if (page < 2) await data.add(findings, `later-${page}`, open("Later"));
    if (!next) break;
    after = next;
  }
  expect(seen).toHaveLength(252);
  expect(new Set(seen).size).toBe(252);
  const closed = await data.list(findings, { status: "dismissed" });
  expect(closed).toMatchObject({ next: null });
  expect(closed.rows).toHaveLength(50);
  expect((await data.list(findings, { status: "open", title: "Later" })).rows).toHaveLength(2);
  expect((await data.list(findings, { reason: undefined, title: "Later" })).rows).toHaveLength(2);
  expect(data.list(findings, {}, { after: "x" })).rejects.toThrow("cursor");
});

test("a value that doesn't fit is refused, also after a partial change", async () => {
  const db = await fixture();
  const data = (await dataFor(db, [findings]))();
  for (const value of [
    { title: "", status: "open" },
    { title: "A", status: "gone" },
    { title: "A", status: "open", extra: 1 },
    { title: "null \0", status: "open" },
    { title: "half \ud800", status: "open" },
    undefined,
  ])
    expect(await data.add(findings, "a", value as never)).toMatchObject({ kind: "invalid" });
  expect(await data.add(findings, "", open("A"))).toMatchObject({ kind: "invalid" });
  expect(await data.add(findings, "k".repeat(201), open("A"))).toMatchObject({ kind: "invalid" });
  const large = { ...open("A"), reason: "ä".repeat(33_000) };
  expect(await data.add(findings, "a", large)).toMatchObject({ kind: "too_large" });

  // Why: Text that only looks like an escape is ordinary text.
  await data.add(findings, "a", open("C:\\u0000"));
  expect(await data.change(findings, "a", 1, { title: "" })).toMatchObject({ kind: "invalid" });
  expect(await data.change(findings, "a", 1, large)).toMatchObject({ kind: "too_large" });
  const kept = await data.change(findings, "a", 1, { reason: "Known" });
  expect(rowIn(kept)).toMatchObject({ revision: 2, value: { reason: "Known" } });
  const cleared = rowIn(await data.change(findings, "a", 2, { reason: undefined }));
  expect(cleared.value).toEqual(open("C:\\u0000"));
});

test("a full plugin refuses new rows and still changes and removes", async () => {
  const db = await fixture();
  const other = collection({ name: "notes", version: 1, value: Finding });
  const at = await dataFor(db, [findings, other]);
  const { revision } = rowIn(await at().add(findings, "a", open("A")));
  await fillRows(db, 9_999, { collection: "notes", scope: "acme/web" });
  expect(await at().add(findings, "b", open("B"))).toMatchObject({ kind: "full" });
  expect(await at().add(findings, "a", open("A"))).toMatchObject({ kind: "exists" });
  expect(await at({}, "other").add(findings, "b", open("B"))).toMatchObject({ kind: "saved" });
  const changed = await at().change(findings, "a", revision, { status: "dismissed" });
  expect(changed.kind).toBe("saved");
  expect(await at().remove(findings, "a", revision + 1)).toEqual({ kind: "removed" });
  expect(await at().add(findings, "b", open("B"))).toMatchObject({ kind: "saved" });
});

test("no other workspace, repository, package or plugin sees a row", async () => {
  const db = await fixture();
  const at = await dataFor(db, [findings]);
  const samePlugin = await dataFor(db, [findings], { package: "@evil/paws-findings" });
  const samePackage = await dataFor(db, [findings], { id: "other-findings", at: 2 });
  await at().add(findings, "a", open("A"), "one");
  for (const data of [
    at({ repository: "acme/web" }),
    at({ repository: null }),
    at({}, "other"),
    samePlugin(),
    samePackage(),
  ]) {
    expect(await data.get(findings, "a")).toBeNull();
    expect((await data.list(findings)).rows).toEqual([]);
    expect(await data.remove(findings, "a", 1)).toEqual({ kind: "removed" });
  }
  expect((await at().list(findings)).rows).toHaveLength(1);
  for (const work of ["web", "else", "gone"])
    expect(await at().add(findings, "b", open("B"), work)).toMatchObject({ kind: "invalid" });
  expect(await at().change(findings, "a", 1, {}, "web")).toMatchObject({ kind: "invalid" });
  expect((await at().get(findings, "a"))!.revision).toBe(1);
  expect(await at({ repository: null }).add(findings, "b", open("B"), "web")).toMatchObject({
    row: { repository: null, itemIds: ["web"] },
  });
});

test("a collection that the plugin doesn't list and another version's rows are out of reach", async () => {
  const db = await fixture();
  const old = (await dataFor(db, [findings]))();
  await old.add(findings, "a", open("A"));
  const secret = collection({ name: "secret", version: 1, value: Finding });
  expect(old.get(secret, "a")).rejects.toThrow('doesn\'t list the collection "secret"');
  const newer = { ...findings, version: 2 };
  const next = (await dataFor(db, [newer], { at: 2 }))();
  expect(old.add(findings, "b", open("B"))).rejects.toThrow("belongs to another version");
  expect(old.change(findings, "a", 1, {})).rejects.toThrow("belongs to another version");
  expect(next.get(newer, "a")).rejects.toThrow("belongs to another version");
  expect(next.list(newer)).rejects.toThrow("belongs to another version");
});

const PACKAGE = "@acme/paws-findings";

const { schema } = collection({
  ...{ name: "findings", version: 2 },
  value: z.strictObject({ name: z.string().max(5), from: z.number(), by: z.string() }),
});

/* Why: Version 2 turns the title into a name. A row called "Bad" has no name that fits. */
async function storeVersion2(db: Db, { at = 2, name = PACKAGE, mark = "v2" } = {}) {
  const code = `
    import { collection, extension } from "${import.meta.resolve("../src/plugins/api")}";
    import { z } from "${import.meta.resolve("zod")}";
    const findings = collection({
      name: "findings", version: 2,
      value: z.strictObject({ name: z.string().max(5), from: z.number(), by: z.string() }),
      convert(row, from) {
        if (row.title === "Throws") throw new Error("secret detail");
        if (row.title === "Waits") return new Promise(() => {});
        if (row.title === "Crashes") process.exit(3);
        return { name: row.title === "Bad" ? "Too long" : row.title, from, by: "${mark}" };
      },
    });
    export default () => extension({
      definition: { kind: "extension", name: "notes", apiVersion: 1, implementationVersion: "${at}.0.0", needs: ["data"] },
      data: [findings],
    });`;
  const bytes = new TextEncoder().encode(code);
  await storePlugin(
    db,
    {
      ...{ format: 1, package: name, version: `${at}.0.0`, kind: "extension", id: "notes" },
      ...{ label: "Findings", apiVersion: 1, needs: ["data"], entry: "plugin.js" },
      ...{ sha256: createHash("sha256").update(bytes).digest("hex") },
      data: [{ name: "findings", version: 2, schema }],
    } as never,
    bytes,
    at,
  );
}
async function startPaws(store: Db, timeoutMs?: number) {
  const folder = mkdtempSync(join(tmpdir(), "paws-plugin-store-"));
  cleanups.push(() => rmSync(folder, { recursive: true, force: true }));
  const installed = await startInstalledPlugins({ store, folder, off: false, timeoutMs });
  return {
    running: installed.ownExtensions!.map((entry) => entry.extension.definition),
    problem: installed.starts.get(PACKAGE)?.[0]?.problem,
  };
}
async function oldRows(many: number) {
  const db = await fixture();
  await dataFor(db, [findings]);
  await fillRows(db, many);
  return db;
}
const linksOf = (db: Db) => db.run((q) => q.all(q.orm.select().from(q.t.pluginRowItem)));
/* Why: A server that dies in the middle of an update, as its database sees it. */
const dyingAfter = (db: Db, steps: number) =>
  new Proxy(db, {
    get(target, key) {
      const part = Reflect.get(target, key) as unknown;
      if (key !== "transaction") return typeof part === "function" ? part.bind(target) : part;
      return (...input: Parameters<Db["transaction"]>) => {
        if (steps-- <= 0) throw new Error("killed");
        return target.transaction(...input);
      };
    },
  });

test("1,200 rows get the new version's shape, with the same keys and links", async () => {
  const db = await oldRows(1_200);
  const before = await rowsOf(db, "findings");
  await seed(db, (q) =>
    q.orm.insert(q.t.pluginRowItem).values([
      { rowId: before[0]!.id, itemId: "one" },
      { rowId: before[1_199]!.id, itemId: "two" },
    ]),
  );
  const links = await linksOf(db);
  await storeVersion2(db);
  expect(await startPaws(db)).toMatchObject({ running: [{ name: "notes" }], problem: null });
  expect(await rowsOf(db, "findings")).toEqual(
    before.map((row) => ({
      ...row,
      ...{ version: 2, addedHash: "", value: { name: "N", from: 1, by: "v2" } },
    })),
  );
  expect(await linksOf(db)).toEqual(links);
  const converted = await rowsOf(db, "findings");
  await startPaws(db);
  expect(await rowsOf(db, "findings")).toEqual(converted);
});

test("one row that can't be converted keeps the new version off and all rows as they were", async () => {
  const db = await oldRows(600);
  const data = (await dataFor(db, [findings], { at: 2 }))();
  await data.add(findings, "bad", open("Bad"));
  const before = await rowsOf(db, "findings");
  await storeVersion2(db, { at: 3 });
  expect(await startPaws(db)).toEqual({
    running: [],
    problem:
      "1 row in \"findings\" can't be converted to version 2. This version didn't start, and no row was changed.",
  });
  expect(await rowsOf(db, "findings")).toEqual(before);

  await fillRows(db, 1, { rowKey: "throws", value: open("Throws") });
  await storeVersion2(db, { at: 4 });
  const { problem } = await startPaws(db);
  expect(problem).toStartWith('2 rows in "findings" can\'t be converted');
  expect(problem).not.toContain("secret");
});

test("a conversion that never ends or crashes keeps the new version off and says why", async () => {
  for (const [title, problem] of [
    ["Waits", "The plugin took too long to convert its data."],
    ["Crashes", "The plugin's process ended. It ended on its own (exit code 3)."],
  ] as const) {
    const db = await oldRows(1);
    await fillRows(db, 1, { rowKey: title, value: open(title) });
    const before = await rowsOf(db, "findings");
    await storeVersion2(db);
    expect(await startPaws(db, 3_000)).toEqual({ running: [], problem });
    expect((await rowsOf(db, "findings")).map(({ value }) => value)).toEqual(
      before.map(({ value }) => value),
    );
  }
});

test("a crash in the middle of a conversion loses nothing and doubles nothing", async () => {
  const db = await oldRows(1_200);
  await storeVersion2(db);
  expect(await startPaws(dyingAfter(db, 2))).toEqual({
    running: [],
    problem: "The plugin failed to start.",
  });
  const half = await rowsOf(db, "findings");
  expect(half.filter(({ nextVersion }) => nextVersion === 2)).toHaveLength(1_000);
  expect(half.every(({ version, value }) => version === 1 && "title" in (value as object))).toBe(
    true,
  );
  expect((await startPaws(db)).problem).toBeNull();
  const after = await rowsOf(db, "findings");
  expect(after.map(({ id }) => id)).toEqual(half.map(({ id }) => id));
  expect(after.every(({ version, nextVersion }) => version === 2 && nextVersion === null)).toBe(
    true,
  );
  expect(after.every(({ value }) => (value as { from: number }).from === 1)).toBe(true);
});

test("two servers that start together convert every row, and none twice", async () => {
  const db = await oldRows(1_200);
  await storeVersion2(db);
  const started = await Promise.all([startPaws(db), startPaws(db)]);
  expect(started.map(({ problem }) => problem)).toEqual([null, null]);
  expect((await rowsOf(db, "findings")).map(({ value }) => value)).toEqual(
    Array.from({ length: 1_200 }, () => ({ name: "N", from: 1, by: "v2" })),
  );
});

test("rows expire by their last change, and imported ones stay", async () => {
  const db = await fixture();
  const kept = collection({ name: "findings", version: 1, value: Finding, keepDays: 30 });
  await dataFor(db, [kept]);
  const day = 86_400_000;
  const now = 100 * day;
  const old = { createdAt: 1, updatedAt: now - 31 * day };
  await fillRows(db, 1_500, old);
  for (const [rowKey, patch] of Object.entries({
    changed: { updatedAt: now - 29 * day },
    imported: { ...old, imported: 1 },
    foreign: { ...old, package: "@other/paws-findings" },
  }))
    await fillRows(db, 1, { rowKey, ...patch });
  await fillRows(db, 1, { ...old, rowKey: "forever", collection: "notes" });
  const own = createOwnExtensions(db, "unused", () => [
    {
      ...{ package: PACKAGE, label: "Findings", build: "one" },
      extension: extension({
        definition: {
          ...{ kind: "extension", name: "notes", apiVersion: 1, implementationVersion: "1.0.0" },
          needs: ["data"],
        },
        data: [kept, collection({ name: "notes", version: 1, value: Finding })],
      }),
    },
  ]);
  const { signal } = new AbortController();
  expect(await own.prune(signal, now)).toBe(1_500);
  expect((await rowsOf(db, "findings")).map(({ rowKey }) => rowKey).toSorted()).toEqual([
    "changed",
    "foreign",
    "imported",
  ]);
  expect(await rowsOf(db, "notes")).toHaveLength(1);
  await expect(own.prune(AbortSignal.abort(), now)).rejects.toThrow();
});

test("a row with two sources stays when the work of one is deleted", async () => {
  const db = await fixture();
  const data = (await dataFor(db, [findings]))();
  await data.add(findings, "a", open("A"), "one");
  await data.add(findings, "a", open("A"), "two");
  await seed(db, (q) => q.orm.delete(q.t.workItemRepository));
  await seed(db, (q) => q.orm.delete(q.t.workStart));
  await seed(db, (q) => q.orm.delete(q.t.workItem).where(eq(q.t.workItem.id, "one")));
  expect(await data.get(findings, "a")).toMatchObject({ value: open("A"), itemIds: ["two"] });
});

test("installing again shows the old rows, and another package with that ID sees none", async () => {
  const db = await fixture();
  await (await dataFor(db, [findings]))().add(findings, "a", open("A"));
  const again = (await dataFor(db, [findings], { at: 2 }))();
  expect(await again.get(findings, "a")).toMatchObject({ value: open("A") });
  const other = (await dataFor(db, [findings], { package: "@other/paws-findings" }))();
  expect(await other.get(findings, "a")).toBeNull();
});
