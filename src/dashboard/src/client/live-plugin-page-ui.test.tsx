import { afterEach, expect, test } from "bun:test";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { setWorkspacePluginSwitchSteps } from "../../../db";
import { button } from "../../../plugins/api";
import {
  incidents,
  needs,
  PACKAGE,
  pageFixture,
  withButtons,
  type PageFixture,
} from "../../../../test/plugin-page-fixture";
import { loadPluginPages } from "./plugin-page-links";
import { openPluginPage } from "./plugin-page-ui";
import { Navigation } from "./shell";
import { fillRows } from "../../../../test/plugin-rows-fixture";
import { waitFor } from "../../../../test/wait-for";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture(...args: Parameters<typeof pageFixture>) {
  const opened = await pageFixture(...args);
  cleanups.push(opened.close);
  return opened;
}
async function show(page: PageFixture, person: "admin" | "member" = "member", search = "") {
  const opened = await openPluginPage(page, person, search);
  cleanups.push(opened.close);
  return opened;
}
const SEEN = Date.UTC(2026, 11, 24, 9, 30);
const full = {
  ...({ title: "Checkout <b>fails</b>", severity: "high", known: false, score: 1234.5 } as const),
  ...{ seen: SEEN, source: "https://errors.example.com/42", cause: "one" },
  note: "First line\nSecond line",
};

test("all seven kinds of values stand in the list and in the details as plain text", async () => {
  const page = await fixture();
  await page.data().add(incidents, "full", full, "one");
  const other = { ...full, title: "Other", known: true, severity: "low" as const };
  await page
    .data()
    .add(incidents, "other", { ...other, source: "https://evil.example/", cause: "two" }, "one");
  const ui = await show(page, "member", "?sort=title");
  await ui.shows("2 rows");
  const cells = ui
    .all("tbody tr")
    .map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const number = new Intl.NumberFormat();
  const [seen, score] = [time.format(SEEN), number.format(1234.5)];
  expect(cells).toEqual([
    [
      ...["Checkout <b>fails</b>", "High", "No", score, seen],
      ...["errors.example.com (opens in a new tab)", "one one"],
    ],
    ["Other", "Low", "Yes", score, seen, "https://evil.example/", "You can't see this work"],
  ]);
  expect(ui.all("tbody b")).toEqual([]);
  const outside = ui
    .all("a[target]")
    .map((link) => [link.getAttribute("href"), link.getAttribute("rel")]);
  expect(outside).toEqual([["https://errors.example.com/42", "noopener noreferrer"]]);

  await ui.click("Checkout <b>fails</b>");
  await ui.shows("Second line");
  const details = ui.all("aside dl > div").map((entry) => entry.textContent);
  expect(details).toContain("TitleCheckout <b>fails</b>");
  expect(details).toContain("NoteFirst line\nSecond line");
  expect(details).toContain("Repositoryacme/app");
  expect(ui.all("aside section").map((entry) => entry.getAttribute("aria-label"))).toEqual([
    "Linked work",
    "History",
  ]);
  expect(ui.window.document.activeElement?.textContent).toBe("Details");
});

test("a copied address shows the same filters, order and row", async () => {
  const page = await fixture();
  for (const [title, severity] of [
    ["A", "high"],
    ["B", "low"],
    ["C", "high"],
  ] as const)
    await page.data().add(incidents, title, { title, severity, known: false }, "one");
  const ui = await show(page);
  await ui.shows("3 rows");
  await ui.enter("Severity", "high");
  await ui.shows("2 rows");
  await ui.click("Title");
  await ui.click("Title");
  await ui.shows("2 rows");
  await ui.click("C");
  await ui.shows("Details");
  const copied = ui.address();
  expect(copied).toMatch(/^\?is\.severity=high&sort=title&order=down&row=\d+$/);
  await cleanups.pop()!();

  const again = await show(page, "member", copied);
  await waitFor(() => again.all("aside dd").length > 0, { what: "the open row" });
  expect(again.labelled("Severity").value).toBe("high");
  const titles = again.all(".pp-open").map((link) => link.textContent);
  expect(titles).toEqual(["C", "A"]);
  expect(again.all("th[aria-sort]").map((head) => head.getAttribute("aria-sort"))).toEqual([
    "descending",
  ]);
  expect(again.all("aside dd")[0]?.textContent).toBe("C");
  await again.click("Close details");
  expect(again.window.document.activeElement?.textContent).toBe("C");
  expect(again.address()).toBe("?is.severity=high&sort=title&order=down");
  expect(again.all("aside")).toEqual([]);
});

test("Show more adds the next rows once", async () => {
  const page = await fixture();
  await fillRows(page.db, 120, {
    ...{ package: PACKAGE, plugin: "incidents", collection: "incidents" },
    value: { title: "Row", severity: "high", known: false },
  });
  const ui = await show(page, "admin");
  const rows = () => ui.all("tbody tr").length;
  await ui.shows("120 rows");
  expect(rows()).toBe(50);
  const { answered } = ui.net;
  ui.net.answered = async () => {
    throw new TypeError("The connection broke off.");
  };
  await ui.click("Show more");
  await ui.shows("Paws couldn't be reached.");
  ui.net.answered = answered;
  await ui.click("Title");
  await waitFor(() => !ui.text().includes("couldn't be reached"), { what: "the other list" });
  await ui.click("Show more");
  expect(rows()).toBe(100);
  await ui.click("Show more");
  expect(rows()).toBe(120);
  expect(ui.named("Show more")).toBeUndefined();
  expect(new Set(ui.all(".pp-open").map((link) => link.dataset.row)).size).toBe(120);
});

test("loading, empty, off, failed, removed and no access each say what is up", async () => {
  const page = await fixture();
  const says = async (part: string, search = "") => {
    const ui = await show(page, "member", search);
    const { promise: seen, resolve } = Promise.withResolvers<void>();
    ui.net.answered = async (response) => {
      await seen;
      return response;
    };
    await ui.shows("Loading…");
    resolve();
    await ui.shows(part);
    await cleanups.pop()!();
  };
  await says("There are no rows yet");
  await says("No row matches these filters", "?is.severity=high");
  await says("This row isn't here", "?row=99");
  const installed = page.running[0]!;
  const { extension } = installed;
  page.running[0] = {
    ...installed,
    extension: { ...extension, page: { ...extension.page!, adminOnly: true } },
  };
  await says("You can't open this page");
  page.running[0] = installed;
  await page.db.run((q) =>
    setWorkspacePluginSwitchSteps(
      q,
      { workspaceId: "w", userId: "admin" },
      { id: "extension:incidents", enabled: false, expectedRevision: 0 },
      1,
    ),
  );
  await says("This plugin is off");
  page.running.length = 0;
  await says("This page doesn't exist");
  page.starts.set("one", [{ kind: "extension", pluginId: "incidents", problem: "It broke." }]);
  await says("This plugin didn't start");
});

async function withRow(value: object = {}, more: object = {}) {
  const page = await fixture(withButtons(more));
  await page.data().add(incidents, "full", { ...full, ...value }, "one");
  const { body } = await page.get("member", "/incidents");
  const ui = await show(page, "member", `?row=${body.rows[0].id}`);
  await ui.shows("Details");
  const presses = () => ui.net.calls.filter(({ path }) => path.endsWith("/press"));
  const stored = async () => (await page.get("admin", `/incidents/rows/${body.rows[0].id}`)).body;
  return { page, ui, presses, stored, id: body.rows[0].id as number };
}

test("a form has a labelled field for each kind and saves what a person typed", async () => {
  const { ui, stored } = await withRow();
  expect(ui.named("Escalate")).toBeUndefined();
  await ui.click("Edit");
  const drawn = ui
    .all("form :is(input, select, textarea)")
    .map((field) => [
      field.getAttribute("aria-label"),
      field.getAttribute("role") ?? field.getAttribute("type") ?? field.tagName.toLowerCase(),
    ]);
  expect(drawn).toEqual([
    ["New title", "text"],
    ["Reason", "textarea"],
    ["Severity", "select"],
    ["Known", "switch"],
    ["Score (optional)", "number"],
    ["Last seen (optional)", "datetime-local"],
    ["Source (optional)", "text"],
  ]);
  expect(ui.window.document.activeElement?.getAttribute("aria-label")).toBe("New title");
  const at = new Date(2026, 0, 2, 3, 4);
  await ui.enter("New title", "");
  await ui.click("Edit", "form");
  await ui.shows("Fill in New title.");
  await ui.enter("New title", "<i>New</i>");
  await ui.enter("Reason", "One\nTwo");
  await ui.enter("Score (optional)", "7");
  await ui.enter("Last seen (optional)", "2026-01-02T03:04");
  ui.labelled("Known").click();
  await ui.click("Edit", "form");
  await ui.shows("Saved.");
  const { row, presses } = await stored();
  expect(row.values).toEqual({
    ...{ title: "<i>New</i>", note: "One\nTwo", severity: "high", known: true, score: 7 },
    ...{ seen: at.getTime(), source: full.source },
  });
  expect(presses).toMatchObject([{ person: "Mia", button: "Edit", kind: "saved" }]);
  await ui.shows("Mia pressed Edit, saved");
  expect(ui.all("form")).toEqual([]);
  expect(ui.all(".pp-open").map((link) => link.textContent)).toEqual(["<i>New</i>"]);
});

test("on a conflict the newer row appears, the typed text stays, and saving again works", async () => {
  const { page, ui, stored, id } = await withRow();
  await ui.click("Edit");
  await ui.enter("New title", "Mine");
  const form = { title: "Theirs", note: "", severity: "low", known: false };
  await page.press("admin", { row: id, button: "edit", form });
  await ui.click("Edit", "form");
  await ui.shows("This row changed in the meantime");
  await waitFor(() => ui.all("aside dd")[0]?.textContent === "Theirs", { what: "the newer row" });
  expect(ui.labelled("New title").value).toBe("Mine");
  await ui.click("Edit", "form");
  await ui.shows("Saved.");
  expect((await stored()).row).toMatchObject({ revision: 3, values: { title: "Mine" } });
});

test("a question comes first, and a double click acts once", async () => {
  const { ui, presses, stored } = await withRow();
  await ui.click("Close");
  await ui.shows("Close this incident for everyone?");
  await ui.click("Cancel", '[role="alertdialog"]');
  await waitFor(() => !ui.text().includes("for everyone?"), { what: "the closed question" });
  expect(presses()).toEqual([]);
  await ui.click("Close");
  await ui.shows("Close this incident for everyone?");
  const yes = ui.named("Close", '[role="alertdialog"]')!;
  yes.click();
  yes.click();
  await ui.shows("Saved.");
  expect(presses()).toHaveLength(1);
  expect((await stored()).row).toMatchObject({ revision: 2, values: { severity: "done" } });
  await waitFor(() => ui.named("Close") === undefined, { what: "no button that doesn't fit" });
});

test("a retry after a lost answer keeps its ID and acts once", async () => {
  const { ui, presses, stored } = await withRow();
  await ui.click("Edit");
  await ui.enter("New title", "Once");
  const { answered } = ui.net;
  ui.net.answered = async () => {
    throw new TypeError("The connection broke off.");
  };
  await ui.click("Edit", "form");
  await ui.shows("Paws does this only once");
  ui.net.answered = answered;
  await ui.click("Edit", "form");
  await ui.shows("Saved.");
  const ids = presses().map(({ body }) => (body as { id: string }).id);
  expect(ids).toHaveLength(2);
  expect(ids[0]).toBe(ids[1]!);
  expect(await stored()).toMatchObject({ row: { revision: 2 }, presses: [{ kind: "saved" }] });
});

test("typed text stays when the newer row can't be loaded", async () => {
  const { page, ui, id } = await withRow();
  await ui.click("Edit");
  await ui.enter("New title", "Mine");
  const form = { title: "Theirs", note: "", severity: "low", known: false };
  await page.press("admin", { row: id, button: "edit", form });
  const { answered } = ui.net;
  ui.net.answered = async (response) => {
    if (ui.net.calls.at(-1)!.path.endsWith("/press")) return response;
    throw new TypeError("The connection broke off.");
  };
  await ui.click("Edit", "form");
  await ui.shows("These details can be old.");
  expect(ui.labelled("New title").value).toBe("Mine");
  ui.net.answered = answered;
  await ui.click("Load again");
  await waitFor(() => !ui.text().includes("can be old"), { what: "the newer row" });
  expect(ui.labelled("New title").value).toBe("Mine");
});

test("a press that the server turns away shows the server's words", async () => {
  const { ui } = await withRow();
  await ui.click("Edit");
  ui.net.answered = async () => Response.json({ error: "Reload the page." }, { status: 403 });
  await ui.click("Edit", "form");
  await ui.shows("Reload the page. You can try again.");
  expect(ui.text()).not.toContain("couldn't be reached");
});

test("a refused or failed press says why, and its form stays", async () => {
  const run = async () => ({ kind: "refused" as const, reason: "<b>Not on a Friday.</b>" });
  const ask = button(needs, incidents, { label: "Ask", run });
  const { page, ui } = await withRow({}, { ask });
  await ui.click("Ask");
  await ui.shows("<b>Not on a Friday.</b>");
  expect(ui.all("[role=alert] b")).toEqual([]);
  await ui.click("Edit");
  page.running.length = 0;
  await ui.click("Edit", "form");
  await ui.shows("No installed plugin has this page.");
});

test("the menu lists a page with its title and icon while a person may open it", async () => {
  const page = await fixture();
  const ui = await show(page);
  const { signal } = new AbortController();
  await loadPluginPages(true, signal);
  const place = ui.body.appendChild(document.createElement("div"));
  const root = createRoot(place);
  cleanups.push(async () => {
    root.unmount();
    await loadPluginPages(false, signal);
  });
  const route = { view: "page", plugin: "incidents" } as const;
  root.render(
    <MemoryRouter>
      <Navigation route={route} counts={{}} />
    </MemoryRouter>,
  );
  const link = () => place.querySelector('a[href="/pages/incidents"]');
  await waitFor(() => link() !== null, { what: "the menu entry" });
  expect(link()!.textContent).toBe("Incidents");
  expect(link()!.getAttribute("aria-current")).toBe("page");
  expect(link()!.querySelector("svg.lucide-bell")).not.toBeNull();
  page.running.length = 0;
  await loadPluginPages(true, signal);
  await waitFor(() => link() === null, { what: "the menu without the page" });
});
