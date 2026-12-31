import { bindingName } from "../src/plugin-settings";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { sealSecret } from "../src/credentials";
import {
  deletePluginDataSteps,
  listWorkspaceAudit,
  replaceSecretSteps,
  setWorkspacePluginSwitchSteps,
  syncWorkspaceMember,
} from "../src/db";
import { setJournalSink } from "../src/journal";
import type { PluginPageResponse, PluginRowResponse } from "../src/dashboard/src/plugin-pages";
import { button, pluginSettings } from "../src/plugins/api";
import { seed } from "./pglite-fixtures";
import {
  incidents,
  needs,
  PACKAGE,
  pageFixture,
  withButtons,
  type PageFixture,
} from "./plugin-page-fixture";
import { fillRows } from "./plugin-rows-fixture";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(...args: Parameters<typeof pageFixture>) {
  const opened = await pageFixture(...args);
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

const row = async (page: PageFixture, person: "admin" | "member" = "admin") =>
  (await list(page, person)).body.rows[0]!;
async function pressable(more?: object, options?: Parameters<typeof pageFixture>[1]) {
  const page = await fixture(withButtons(more), options);
  await page.data().add(incidents, "one", incident("One"), "one");
  return { page, id: (await row(page)).id };
}

test("a button writes the row, and its history and the audit log name the person", async () => {
  const { page, id } = await pressable();
  expect((await row(page, "member")).buttons).toEqual(["edit", "close"]);
  const { body } = await page.press("member", { row: id, button: "close" });
  expect(body.result).toEqual({ kind: "saved", message: null });
  expect(body.row).toMatchObject({
    ...{ id, revision: 2, values: { severity: "done" }, buttons: ["edit"] },
  });
  await page.press("admin", { row: id, button: "escalate", revision: 2 });
  const { presses } = (await page.get("member", `/incidents/rows/${id}`)).body;
  expect(presses).toMatchObject([
    { button: "Escalate", person: "Ada", kind: "done" },
    { button: "Close", person: "Mia", kind: "saved" },
  ]);
  const { entries } = await listWorkspaceAudit(page.db, "w", Number.MAX_SAFE_INTEGER);
  expect(entries.map(({ actorName, action, subject }) => [actorName, action, subject])).toEqual([
    ["Ada", "plugin.page.pressed", `extension:incidents escalate row ${id}`],
    ["Mia", "plugin.page.pressed", `extension:incidents close row ${id}`],
  ]);
});

test("two people press at once: one is saved, the other gets the newer row", async () => {
  const { page, id } = await pressable();
  const form = { note: "Seen", severity: "low", known: true };
  const answers = await Promise.all(
    (["admin", "member"] as const).map(async (person) => {
      const { body } = await page.press(person, {
        ...{ row: id, button: "edit", form: { ...form, title: person } },
      });
      return { person, ...body };
    }),
  );
  const saved = answers.find(({ result }) => result.kind === "saved")!;
  const late = answers.find(({ result }) => result.kind === "conflict")!;
  for (const { row: newer } of [saved, late])
    expect(newer).toMatchObject({ revision: 2, values: { title: saved.person } });
  const again = await page.press(late.person, {
    ...{ row: id, button: "edit", revision: late.row.revision },
    form: { ...form, title: late.person },
  });
  expect(again.body.row).toMatchObject({ revision: 3, values: { title: late.person } });
});

test("a wrong form, a missing right and a button that doesn't fit never reach the plugin", async () => {
  let ran = 0;
  const run = async () => {
    ran += 1;
    return { kind: "done" as const };
  };
  const form = z.strictObject({ reason: z.string().min(1).max(5) });
  const { page, id } = await pressable({
    ask: button(needs, incidents, { label: "Ask", form, run }),
    reopen: button(needs, incidents, { label: "Reopen", when: { severity: "done" }, run }),
    admins: button(needs, incidents, { label: "Admins", adminOnly: true, run }),
  });
  const tries: [object, number, string][] = [
    [{ button: "ask" }, 400, "invalid"],
    [{ button: "ask", form: { reason: "too long" } }, 400, "invalid"],
    [{ button: "ask", form: { reason: "ok", more: 1 } }, 400, "invalid"],
    [{ button: "close", form: { more: 1 } }, 400, "invalid"],
    [{ button: "ask", form: "text" }, 400, "invalid"],
    [{ button: "ask", id: "1" }, 400, "invalid"],
    [{ button: "reopen" }, 409, "refused"],
    [{ button: "toString" }, 409, "refused"],
    [{ button: "admins" }, 403, "no_access"],
    [{ button: "close", row: 999_999 }, 404, "no_row"],
  ];
  for (const [body, status, problem] of tries)
    expect(await page.press("member", { row: id, ...body })).toMatchObject({
      ...{ status, body: { problem } },
    });
  const old = await page.press("member", { row: id, button: "admins", revision: 7 });
  expect(old.status).toBe(403);
  expect(ran).toBe(0);
  expect((await page.press("admin", { row: id, button: "admins" })).body.result.kind).toBe("done");
  expect(ran).toBe(1);
  expect((await row(page)).revision).toBe(1);
});

test("a press that isn't JSON is refused as one", async () => {
  const { page } = await pressable();
  const response = await page.send(
    "member",
    new Request("https://paws.example.test/api/plugin-pages/incidents/press", {
      ...{ method: "POST", headers: { "content-type": "application/json" }, body: "{" },
    }),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ problem: "invalid" });
});

test("a person who lost access while the page was open can't act", async () => {
  const { page, id } = await pressable();
  const act = () => page.press("member", { row: id, button: "close" });
  page.sees.member.length = 0;
  expect(await act()).toMatchObject({ status: 404, body: { problem: "no_row" } });
  page.sees.member.push("item:one");
  await syncWorkspaceMember(page.db, {
    ...{ workspaceId: "w", userId: "member", role: "member", active: false, teamIds: [], now: 2 },
  });
  expect(await act()).toMatchObject({ status: 403, body: { problem: "no_access" } });
  expect((await row(page)).revision).toBe(1);
});

test("one press ID acts once, also when it is sent twice at the same time", async () => {
  let ran = 0;
  const { page, id } = await pressable(
    {
      count: button(needs, incidents, {
        label: "Count",
        run: async (_paws, { change }) => {
          ran += 1;
          return change({ score: ran });
        },
      }),
    },
    { pressMs: 1_000 },
  );
  const body = { id: crypto.randomUUID(), row: id, button: "count" };
  const both = await Promise.all([page.press("member", body), page.press("member", body)]);
  const answers = [...both, await page.press("member", body)];
  expect(answers.map((answer) => answer.body.result.kind)).toEqual(["saved", "saved", "saved"]);
  expect(answers.at(-1)!.body.row).toMatchObject({ revision: 2, values: { score: 1 } });
  expect(ran).toBe(1);
  for (const [person, other] of [
    ["member", { button: "close" }],
    ["member", { revision: 2 }],
    ["admin", {}],
  ] as const)
    expect(await page.press(person, { ...body, ...other })).toMatchObject({
      ...{ status: 409, body: { problem: "refused" } },
    });

  await seed(page.db, (q) =>
    q.orm.update(q.t.pluginPagePress).set({ result: null, createdAt: Date.now() - 60_000 }),
  );
  const broken = await page.press("member", body);
  expect(broken.body.result.kind).toBe("uncertain");
  expect(broken.body.result.message).toContain("nobody knows what it did");
  expect(ran).toBe(1);
});

test("a plugin that throws, is too slow or gives a secret away gets a short message", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-page-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const KEY = "correct-horse-battery";
  let late: Promise<unknown> | undefined;
  const { page, id } = await pressable(
    {
      throws: button(needs, incidents, {
        label: "Throws",
        run: async () => {
          throw new Error(`Bad key ${KEY}`);
        },
      }),
      cut: button(needs, incidents, {
        label: "Cut",
        run: async () => ({ kind: "done", message: `\0${"x".repeat(399)}\u{1f600}` }),
      }),
      odd: button(needs, incidents, { label: "Odd", run: async () => ({ html: "<b>" }) as never }),
      tells: button(needs, incidents, {
        label: "Tells",
        run: async (paws) => ({
          ...{ kind: "refused" as const },
          reason: `${await paws.secret("api-key")} was refused. ${"x".repeat(1_000)}`,
        }),
      }),
      slow: button(needs, incidents, {
        label: "Slow",
        run: async (paws, { change }) => {
          await new Promise((resolve) => paws.signal.addEventListener("abort", resolve));
          late = change({ title: "Too late" });
          return late as never;
        },
      }),
    },
    { dir, pressMs: 300 },
  );
  const installed = page.running[0]!;
  const set = (values: z.ZodObject) => {
    const secrets = z.strictObject({
      "api-key": z.string().meta({ title: "API key", credentialKind: "api-key" }),
    });
    const settings = pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets });
    const definition = { ...installed.extension.definition, settings };
    page.running[0] = { ...installed, extension: { ...installed.extension, definition } };
  };
  set(z.strictObject({ team: z.string().meta({ title: "Team" }) }));
  const early = await page.press("member", { row: id, button: "tells" });
  expect(early).toMatchObject({ status: 409, body: { problem: "refused" } });
  expect(early.body.error).toContain("settings of this plugin");
  set(z.strictObject({}));
  const name = bindingName("w", "extension:incidents", "api-key", "api-key");
  await page.db.run((q) => replaceSecretSteps(q, name, sealSecret(dir, name, KEY), 0));
  const result = async (what: string) => {
    const { status, body } = await page.press("member", { row: id, button: what });
    expect(status).toBe(200);
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(body.result.message.length).toBeLessThanOrEqual(400);
    return body.result.kind;
  };
  const logged: string[] = [];
  cleanups.push(setJournalSink((line) => logged.push(line)));
  expect(await result("throws")).toBe("failed");
  expect(logged.join("\n")).toContain("plugin=incidents button=throws result=failed");
  expect(logged.join("\n")).not.toContain("Bad key");
  expect(await result("cut")).toBe("done");
  expect(await result("odd")).toBe("failed");
  expect(await result("tells")).toBe("refused");
  expect(await result("slow")).toBe("uncertain");
  await expect(late).rejects.toThrow();
  expect((await row(page)).revision).toBe(1);
});

test("presses go after 180 days, and with the plugin's data", async () => {
  const { page, id } = await pressable();
  await page.press("admin", { row: id, button: "escalate" });
  const presses = async () =>
    (await page.get("admin", `/incidents/rows/${id}`)).body.presses.length;
  const { signal } = new AbortController();
  const days = (count: number) => Date.now() + count * 86_400_000;
  expect(await page.own.prune(signal, days(179))).toBe(0);
  expect(await presses()).toBe(1);
  expect(await page.own.prune(signal, days(181))).toBe(1);
  expect(await presses()).toBe(0);
  await page.press("admin", { row: id, button: "escalate" });
  await page.db.transaction((q) => deletePluginDataSteps(q, PACKAGE));
  expect(await page.db.run((q) => q.all(q.orm.select().from(q.t.pluginPagePress)))).toEqual([]);
});
