import { afterEach, expect, test } from "bun:test";
import { setWorkspacePluginSwitchSteps } from "../../../db";
import {
  incidents,
  PACKAGE,
  pageFixture,
  type PageFixture,
} from "../../../../test/plugin-page-fixture";
import { openPluginPage } from "./plugin-page-ui";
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
