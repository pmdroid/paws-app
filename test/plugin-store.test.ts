import { afterEach, expect, test } from "bun:test";
import { z } from "zod";
import type { Db } from "../src/db";
import { collection, type DataPart } from "../src/plugins/api";
import { tempStore } from "./pglite";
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
