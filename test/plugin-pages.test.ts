import { afterEach, expect, test } from "bun:test";
import { setWorkspacePluginSwitchSteps } from "../src/db";
import type { PluginPageResponse, PluginRowResponse } from "../src/dashboard/src/plugin-pages";
import type { Extension } from "../src/plugins/api";
import { seed } from "./pglite-fixtures";
import { incidents, PACKAGE, pageFixture, type PageFixture } from "./plugin-page-fixture";
import { fillRows } from "./plugin-rows-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(change?: Partial<Extension>) {
  const opened = await pageFixture(change);
  cleanups.push(opened.close);
  return opened;
}
const incident = (title: string, more: object = {}) =>
  ({ title, severity: "high", known: false, ...more }) as const;
const titles = ({ body }: { body: PluginPageResponse }) =>
  body.rows.map(({ values }) => values.title);
const list = (page: PageFixture, person: "admin" | "member", search = "") =>
  page.get(person, `/incidents${search}`) as Promise<{ status: number; body: PluginPageResponse }>;

test("a person sees the rows of work they may see, in lists, counts and by address", async () => {
  const page = await fixture();
  const data = page.data();
  await data.add(incidents, "own", incident("Own"), "one");
  await data.add(incidents, "admins", incident("Admins"), "two");
  await data.add(incidents, "both", incident("Both"), "one");
  await data.add(incidents, "both", incident("Both"), "two");
  await data.add(incidents, "none", incident("None"));
  await page.data("acme/web").add(incidents, "web", incident("Web"), "web");

  const member = await list(page, "member", "?sort=title");
  expect(titles(member)).toEqual(["Own", "Web"]);
  expect(member.body.total).toBe(2);
  const admin = await list(page, "admin", "?sort=title");
  expect(titles(admin)).toEqual(["Admins", "Both", "None", "Own"]);
  expect(admin.body.total).toBe(4);

  const at = (title: string) => admin.body.rows.find(({ values }) => values.title === title)!.id;
  const missing = await page.get("member", "/incidents/rows/999999");
  expect(missing.status).toBe(404);
  for (const hidden of ["Admins", "Both", "None"])
    expect(await page.get("member", `/incidents/rows/${at(hidden)}`)).toEqual(missing);
  const shown = await page.get("member", `/incidents/rows/${at("Own")}`);
  expect((shown.body as PluginRowResponse).row).toMatchObject({
    ...{ revision: 1, repository: "acme/app", values: incident("Own") },
    items: [{ key: "one", title: expect.any(String) }],
  });

  page.sees.member.push("item:two");
  expect(titles(await list(page, "member", "?sort=title"))).toEqual([
    "Admins",
    "Both",
    "Own",
    "Web",
  ]);
});

test("another workspace, package or version of the rows stays off the page", async () => {
  const page = await fixture();
  const row = {
    ...{ package: PACKAGE, plugin: "incidents", collection: "incidents" },
    value: incident("N"),
  };
  await fillRows(page.db, 1, row);
  await fillRows(page.db, 1, { ...row, workspaceId: "other" });
  await fillRows(page.db, 1, { ...row, package: "@other/paws-incidents" });
  await fillRows(page.db, 1, { ...row, rowKey: "newer", version: 2 });
  expect((await list(page, "admin")).body.total).toBe(1);
});

test("a page shows 50 rows at a time, filtered and sorted, and misses none", async () => {
  const page = await fixture();
  const row = { package: PACKAGE, plugin: "incidents", collection: "incidents" };
  for (let score = 0; score < 60; score++)
    await fillRows(page.db, 2, {
      ...{ ...row, scope: `r${score}`, updatedAt: score },
      value: incident(`S${score}`, { score, known: score % 2 === 0 }),
    });
  await fillRows(page.db, 5, { ...row, value: incident("No score", { severity: "low" }) });

  const all: number[] = [];
  let next: string | null = "";
  const pages: number[] = [];
  while (next !== null) {
    const { body } = await list(page, "admin", `?sort=score&order=down${next && `&after=${next}`}`);
    pages.push(body.rows.length);
    expect(body.total).toBe(125);
    all.push(...body.rows.map(({ values }) => (values.score as number | undefined) ?? -1));
    next = body.next;
  }
  expect(pages).toEqual([50, 50, 25]);
  expect(all).toEqual([
    ...Array.from({ length: 120 }, (_, at) => 59 - Math.floor(at / 2)),
    ...[-1, -1, -1, -1, -1],
  ]);
  expect((await list(page, "admin")).body.rows[0]!.values.score).toBe(59);

  const known = await list(page, "admin", "?is.known=true&is.severity=high");
  expect(known.body.total).toBe(60);
  expect(known.body.rows.every(({ values }) => values.known === true)).toBe(true);
  expect((await list(page, "admin", "?is.severity=low")).body.total).toBe(5);
  expect((await list(page, "admin", "?is.severity=unknown&is.title=S1")).body.total).toBe(125);
  for (const after of ["x", btoa('["oops",1]'), btoa("[null]")])
    expect(await list(page, "admin", `?after=${after}`)).toMatchObject({
      ...{ status: 400, body: { problem: "invalid" } },
    });
});

test("links open only on the plugin's hosts or the tracker, and hidden work has no name", async () => {
  const page = await fixture();
  const data = page.data();
  await seed(page.db, (q) =>
    q.orm.update(q.t.workItem).set({ issueUrl: "https://tracker.example.com/one" }),
  );
  const sources = {
    own: "https://errors.example.com/1",
    tracker: "https://tracker.example.com/two",
    other: "https://evil.example.com/1",
    plain: "http://errors.example.com/1",
    script: "javascript:alert(1)",
  };
  for (const [name, source] of Object.entries(sources))
    await data.add(incidents, name, incident(name, { source, cause: "one" }), "one");
  await data.add(incidents, "hidden", incident("hidden", { cause: "two", tags: ["x"] }), "one");
  const { body } = await list(page, "member");
  const row = (name: string) => body.rows.find(({ values }) => values.title === name)!;
  expect(Object.fromEntries(Object.keys(sources).map((name) => [name, row(name).links]))).toEqual({
    own: { source: sources.own },
    tracker: { source: sources.tracker },
    ...{ other: {}, plain: {}, script: {} },
  });
  expect(row("own").work).toEqual({ cause: { key: "one", title: expect.any(String) } });
  expect(row("hidden").work).toEqual({ cause: null });
  expect(JSON.stringify(row("hidden"))).not.toContain("two");
  page.sees.member = [];
  expect((await list(page, "member")).body.total).toBe(0);
});

test("the list has the columns with short text, and an open row has everything", async () => {
  const page = await fixture();
  const note = "n".repeat(4_000);
  await page.data().add(incidents, "a", incident("t".repeat(200), { note, tags: ["x"] }), "one");
  const { body } = await list(page, "member");
  expect(body.page).toMatchObject({
    ...{ plugin: "incidents", title: "Incidents", icon: "bell" },
    filters: ["severity", "known"],
  });
  expect(body.page.fields.map(({ name, kind }) => [name, kind])).toEqual([
    ["title", "text"],
    ["severity", "choice"],
    ["known", "boolean"],
    ["score", "number"],
    ["seen", "time"],
    ["source", "link"],
    ["cause", "work"],
    ["note", "text"],
  ]);
  expect(Object.keys(body.rows[0]!.values)).toEqual(["title", "severity", "known"]);
  const open = await page.get("member", `/incidents/rows/${body.rows[0]!.id}`);
  expect(open.body.row.values.note).toBe(note);
  expect(open.body.row.values).not.toHaveProperty("tags");
});

test("a page that is off, failed, gone or for admins says so and leaves the menu", async () => {
  const page = await fixture();
  const link = { plugin: "incidents", title: "Incidents", icon: "bell" };
  expect((await page.get("member")).body).toEqual({ pages: [link] });
  const [installed] = page.running;
  const { page: shown } = installed!.extension;
  page.running[0] = {
    ...installed!,
    extension: { ...installed!.extension, page: { ...shown!, adminOnly: true } },
  };
  expect((await page.get("member")).body).toEqual({ pages: [] });
  expect((await page.get("admin")).body).toEqual({ pages: [link] });
  const refused = async (person: "admin" | "member") => {
    const { status, body } = await page.get(person, "/incidents");
    expect((await page.get(person, "/incidents/rows/1")).body).toEqual(body);
    return [status, body.problem];
  };
  expect(await refused("member")).toEqual([403, "no_access"]);

  await page.db.run((q) =>
    setWorkspacePluginSwitchSteps(
      q,
      { workspaceId: "w", userId: "admin" },
      { id: "extension:incidents", enabled: false, expectedRevision: 0 },
      1,
    ),
  );
  expect((await page.get("admin")).body).toEqual({ pages: [] });
  expect(await refused("admin")).toEqual([409, "off"]);

  page.running.pop();
  expect(await refused("admin")).toEqual([404, "removed"]);
  const start = { kind: "extension", pluginId: "incidents", problem: "secret reason" };
  page.starts.set(PACKAGE, [start]);
  expect(await refused("admin")).toEqual([409, "failed"]);
  expect(JSON.stringify(await page.get("member", "/incidents"))).not.toContain("secret");
});
