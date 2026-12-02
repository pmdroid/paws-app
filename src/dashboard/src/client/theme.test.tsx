import {
  openedView,
  fullStatusFixture,
  overviewOf,
  issueList,
  pageData,
} from "../../test/fixtures";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { themedMarkup } from "./theme";
import { statePill } from "./format";
import { render } from "./render";
import { checkListKey } from "./closeout";
import { linearConnectionMarkup } from "./workspace";
import { runnerDetailMarkup, type Runner } from "./runners";

function markup(html: string) {
  return renderToStaticMarkup(<>{themedMarkup(html)}</>);
}

function ready(
  view: "overview" | "questions" | "issues",
  id: string | null = null,
  closeout = openedView(),
) {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout,
    ...pageData(fullStatusFixture(), { view, id }),
  });
}

function classNames(html: string, marker: string): string[] {
  return [...html.matchAll(/class="([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .filter((value) => value.split(/\s+/).includes(marker));
}

test("markup renders ui components while retaining action hooks and native form fields", () => {
  const html = markup(
    '<form id="settings"><label for="agent">Agent</label><select id="agent" name="agent"><option value="claude">Claude</option><option value="codex" selected>Codex</option></select><label><input type="checkbox" name="inherit" checked>Inherit</label><input name="model" value="test"><button type="submit" data-settings="save">Save</button></form>',
  );
  expect(html).toContain('data-slot="native-select"');
  expect(html).toContain('type="checkbox"');
  expect(html).toContain('data-slot="input"');
  expect(html).toContain('data-slot="button"');
  expect(html).toContain('name="agent"');
  expect(html).toContain('value="codex" selected');
  expect(html).toContain('name="inherit"');
  expect(html).toContain('data-settings="save"');
});

test("state pills render a mono badge with a leading dot in the state's color", () => {
  const pill = (state: string, label: string) => {
    const { document } = new Window();
    document.body.innerHTML = markup(statePill(state, label));
    return document.body.firstElementChild!;
  };
  const running = pill("running", "Running");
  expect(running.getAttribute("data-slot")).toBe("badge");
  expect(running.classList.contains("text-state-running")).toBe(true);
  expect(running.classList.contains("font-mono")).toBe(true);
  expect(running.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
  expect(running.firstElementChild?.classList.contains("rounded-full")).toBe(true);
  expect(running.textContent).toBe("Running");
  const queued = pill("queued", "Queued");
  expect(queued.classList.contains("text-muted-foreground")).toBe(true);
  expect([...queued.classList].some((name) => name.startsWith("text-state-"))).toBe(false);
});

test("every dashboard view renders without authored inline styles", () => {
  for (const view of ["overview", "issues", "questions", "settings", "runners"] as const) {
    const rendered = render({
      route: { view, id: null },
      phase: "ready",
      overview: overviewOf(fullStatusFixture()),
      error: null,
      engineUrl: null,
    });
    expect(rendered.content).not.toContain("style=");
    expect(markup(rendered.content).length).toBeGreaterThan(0);
  }
});

test("question options separate the number, label, and recommendation", () => {
  const html = markup(ready("questions").content);
  const options = classNames(html, "opt");
  expect(options.length).toBeGreaterThan(0);
  for (const value of options) {
    expect(value).toContain("grid-cols-[auto_minmax(0,1fr)_auto]");
    expect(value).toContain("gap-x-3");
    expect(value).not.toContain("py-3");
  }
  expect(classNames(html, "opts")[0]).toContain("gap-1");
  expect(classNames(html, "claim")[0]).toContain("items-center");
  const head = classNames(html, "qh")[0] ?? "";
  expect(head).toContain("items-center");
  expect(head).toContain("grid-cols-[minmax(0,1fr)_auto]");
  expect(head).toContain("[&amp;&gt;.title]:col-span-full");
});

test("overview keeps action rows responsive without delivery columns", () => {
  const html = markup(ready("overview").content);
  const rows = classNames(html, "overview-row");
  expect(rows.length).toBeGreaterThan(0);
  for (const value of rows) {
    expect(value).toContain("flex-wrap");
    expect(value).toContain("justify-between");
  }
  expect(classNames(html, "overview-copy")[0]).toContain("break-words");
  expect(html).not.toContain("overview-columns");
});

test("run checks, transcripts, and stop controls keep their columns aligned", () => {
  const closeout = openedView();
  closeout.open[`section\n${checkListKey("ENG-101", 1)}`] = true;
  const html = markup(ready("issues", "ENG-101", closeout).content);
  const checks = classNames(html, "chk").filter((value) => !value.includes("section-toggle"));
  expect(checks.length).toBeGreaterThan(1);
  for (const value of checks) {
    expect(value).toContain("focus-visible:outline-2");
    expect(html).toContain("check-command");
    expect(html).toContain("check-meta");
    expect(value).not.toContain("flex-wrap");
  }
  const lines = classNames(html, "ln");
  expect(lines.length).toBeGreaterThan(0);
  for (const value of lines) {
    expect(value).toContain("grid-cols-[auto_auto_minmax(0,1fr)]");
    expect(value).not.toContain("flex-wrap");
  }
  const action = markup(
    '<div class="row"><button class="btn" type="button">Pause item</button><details><summary>Stop this item</summary><p>Stop this item and keep its branch?</p><button class="btn" type="button">Confirm stop</button></details></div>',
  );
  const summary = action.match(/<summary class="([^"]*)"/)?.[1] ?? "";
  expect(summary).toContain("inline-flex");
  expect(summary).toContain("min-h-control");
  expect(summary).toContain("px-4");
  const details = action.match(/<details class="([^"]*)"/)?.[1] ?? "";
  expect(details).not.toContain("my-2");
  expect(details).toContain("self-start");
});

test("the Linear connection lines up in columns", () => {
  const linear = linearConnectionMarkup("Acme");
  expect(linear).toContain('class="settings-account"');
  expect(linear).toContain('class="row"');
  expect(linear).toContain(">Acme</span>");
  const connected = markup(linear);
  expect(classNames(connected, "settings-account")[0]).toContain("items-start");
});

test("light appearance does not let the system color scheme paint controls", () => {
  const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
  expect(css).toContain("html.light");
  expect(css).toContain("html.dark");
  expect(css).toContain("appearance: none");
  expect(css).not.toMatch(/@media[^{]*prefers-color-scheme:\s*dark/);
});

test("issues list shows blockers without positioned CSS", () => {
  const snapshot = fullStatusFixture();
  const rendered = render({
    route: { view: "issues", id: null },
    phase: "ready",
    issues: issueList(snapshot),
    error: null,
    engineUrl: null,
  });
  expect(rendered.content).toContain("Blocked by");
  expect(rendered.content).not.toContain("style=");
  expect(markup(rendered.content)).toMatch(
    /<div role="row" data-issue-state=[^>]+class="ds-row issue-columns issue-row"/,
  );
});

describe("runner card", () => {
  const now = 1_000_000_000;
  const GB = 1024 ** 3;
  const runner: Runner = {
    id: "01JRUNNER0000000000000000A",
    name: "a-runner-with-a-rather-long-host-name-for-a-phone",
    ownerUserId: "owner",
    status: "active",
    metrics: {
      cpuPercent: 97,
      cpuCount: 16,
      memoryTotalBytes: 28 * GB,
      memoryAvailableBytes: 16 * GB,
      load1: 24.86,
      load5: 10.59,
      load15: 5.98,
      diskTotalBytes: 953 * GB,
      diskFreeBytes: 223 * GB,
      reportedAt: now - 5_000,
    },
    os: { id: "ubuntu", version: "24.04" },
    version: "1.4.0",
    idle: false,
    slots: { used: 3, total: 16 },
    concurrency: { desired: 3, applied: 3, ceiling: 16 },
  };
  const card = (patch: Partial<Runner> = {}) =>
    markup(
      runnerDetailMarkup(
        { ...runner, ...patch },
        {
          now,
          serverVersion: "1.4.0",
          policy: { ownerUserId: "owner" },
          userId: "owner",
          role: "admin",
          busy: false,
        },
      ),
    );

  test("gauges fill to their value, accent when normal and warn when high", () => {
    const html = card();
    expect(html).toContain('style="width:97%"');
    expect(html).toContain('style="width:43%"');
    const fills = [...html.matchAll(/<span class="([^"]*)" style="width:(\d+)%"/g)];
    expect(fills.map((match) => [match[2], match[1]!.includes("bg-state-warn")])).toEqual([
      ["97", true],
      ["43", false],
      ["77", false],
      ["100", true],
    ]);
    expect(
      html.match(/class="slot-mark h-6[^"]*border-dashed bg-secondary-background/g),
    ).toHaveLength(1);
    const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
    expect(css).toContain("--color-gauge:");
  });

  test("stale gauges fade and lose their color", () => {
    const html = card({ metrics: { ...runner.metrics!, reportedAt: now - 60_000 } });
    expect(classNames(html, "runner-gauges")[0]).toContain("grayscale");
    expect(classNames(html, "runner-gauges")[0]).toContain("opacity-60");
    expect(classNames(card(), "runner-gauges")[0]).not.toContain("grayscale");
  });

  test("the card fits a 390 px phone without horizontal scroll", () => {
    const html = card();
    // Two gauge columns on phones, four from lg; settings stack until sm.
    const gauges = classNames(html, "runner-gauges")[0]!;
    expect(gauges).toContain("grid-cols-2");
    expect(gauges).toContain("lg:grid-cols-4");
    expect(gauges).toContain("min-w-0");
    expect(classNames(html, "runner-setting")[0]).toContain("grid-cols-1");
    expect(classNames(html, "runner-setting")[0]).toContain("sm:grid-cols-[10rem_minmax(0,1fr)]");
    // Every gauge reserves its label and bar rows, so bars in a row line up.
    for (const value of classNames(html, "runner-gauge")) {
      expect(value).toContain("content-start");
      expect(value).toContain("grid-rows-[1.75rem]");
    }
    // Labels never shrink below their text; values and details take the remaining column.
    for (const value of classNames(html, "runner-gauge")) {
      expect(value).toContain("grid-cols-[auto_minmax(0,1fr)]");
      expect(value).toContain("min-w-0");
    }
    // Rows wrap rather than widen the page.
    for (const name of ["runner-meta", "runner-status", "runner-block-head"])
      expect(classNames(html, name)[0]).toContain("flex-wrap");
    expect(classNames(html, "runner-title")[0]).toContain("min-w-0");
    expect(classNames(html, "runner-head")[0]).toContain("min-w-0");
    // The bar takes the column width, and the concurrency field stays compact.
    expect(html).toContain("flex h-4 w-full overflow-hidden");
    expect(classNames(html, "concurrency-input")[0]).toContain("w-16");
    expect(classNames(html, "concurrency-input")[0]).not.toContain("w-full");
    expect(html).not.toMatch(/(?:^|[\s"])(?:min-)?w-\[\d/);
  });
});

describe("settings sections", () => {
  const section = (body: string) =>
    markup(
      `<section class="settings-section"><div class="settings-label"><h2>Storage</h2></div><div class="col">${body}</div></section>`,
    );

  const sectionLayout = (html: string) =>
    classNames(html, "settings-section")[0]!.replaceAll("&gt;", ">").replaceAll("&amp;", "&");

  test("a retention value sits beside its label and wraps after it on phones", () => {
    const html = section(
      '<div class="settings-field"><label for="storage-days">Delete Closeout logs after N days</label><input id="storage-days" name="days" type="number" value="14"><small class="sub">0 = keep forever</small></div>',
    );
    const field = classNames(html, "settings-field")[0]!;
    expect(field).toContain("flex-wrap");
    expect(field).toContain("items-center");
    expect(field).not.toContain("flex-col");
    expect(html).toMatch(/<input[^>]*class="[^"]*\bw-28\b[^"]*"[^>]*id="storage-days"/);
    expect(html).not.toMatch(/<input[^>]*class="[^"]*\bw-full\b[^"]*"[^>]*id="storage-days"/);
  });

  test("text fields stack under their label and stop at a readable measure", () => {
    const html = section(
      '<div class="settings-field"><label for="bucket">Bucket</label><input id="bucket" name="bucket"></div>',
    );
    expect(classNames(html, "settings-field")[0]).toContain("flex-col");
    const layout = sectionLayout(html);
    expect(layout).toContain("[&_p]:max-w-prose");
    expect(layout).toContain("[&_:is(input,textarea,[data-slot=native-select-wrapper])]:max-w-2xl");
  });

  test("a nested section gives inventories the width beside a fixed label column", () => {
    const layout = sectionLayout(section(""));
    expect(layout).toContain("grid-cols-1");
    expect(layout).toContain("lg:grid-cols-[16rem_minmax(0,1fr)]");
    expect(layout).toContain("[&>button]:justify-self-start");
    expect(layout).toContain("[&>p]:col-span-full");
    expect(layout).toContain(
      "[&_:is(.col,form,fieldset,.settings-label)>:is(button,a.btn)]:self-start",
    );
  });

  test("number inputs outside a settings field keep their width", () => {
    const html = markup('<div class="col"><input id="count" type="number" value="3"></div>');
    expect(html).toMatch(/<input[^>]*class="[^"]*\bw-full\b[^"]*"[^>]*id="count"/);
    expect(html).not.toContain("w-28");
  });
});
