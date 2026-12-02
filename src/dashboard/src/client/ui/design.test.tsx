import { expect, test } from "bun:test";
import {
  Window,
  type HTMLElement as TestElement,
  type HTMLInputElement as TestInput,
} from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { ITEM_STATES } from "../../contract";
import { themedMarkup } from "../theme";
import * as markup from "./design-markup";
import { focusFilterOnSlash } from "../shortcuts";

function render(html: string) {
  const document = new Window().document;
  document.body.innerHTML = renderToStaticMarkup(themedMarkup(html));
  return document;
}

test("status glyphs have names and distinct shapes with neutral labels", () => {
  const document = render(ITEM_STATES.map((state) => markup.statusGlyph({ state })).join(""));
  const statuses = [...document.querySelectorAll(".ds-status")];
  expect(statuses.map((node) => node.textContent)).toEqual([
    "Queued",
    "Planning",
    "Running",
    "Needs input",
    "Closeout",
    "Merge queue",
    "Merged",
    "Completed",
    "Stopped",
    "Needs a person",
  ]);
  const glyphs = statuses.map((node) => node.querySelector("svg")!);
  expect(glyphs.every((svg) => svg.getAttribute("width") === "14")).toBe(true);
  expect(new Set(glyphs.map((svg) => svg.innerHTML)).size).toBe(8);
  const standalone = render(markup.statusGlyph({ state: "stopped", glyphOnly: true }));
  expect(standalone.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("Stopped");
});

test("row renderers retain columns, selection and group counts", () => {
  const document = render(
    markup.gridRow(
      { columnHead: true, style: { gridTemplateColumns: "1fr 1fr" } },
      "<span>ID</span><span>Title</span>",
    ) +
      markup.groupHeader({ state: "queued", name: "Queued", count: 2 }) +
      markup.gridRow({ selected: true }, "<span>PAS-1</span><span>Example</span>"),
  );
  const head = document.querySelector<TestElement>(".ds-column-head");
  expect(head?.style.gridTemplateColumns).toBe("1fr 1fr");
  expect(head?.children.length).toBe(2);
  expect(document.querySelector(".ds-group .ds-count")?.textContent).toBe("2");
  expect(document.querySelector('.ds-row[data-selected="true"]')?.textContent).toBe("PAS-1Example");
});

test("toolbar exposes the active filter, count, removable chip and a named search", () => {
  const document = render(
    markup.toolbar(
      "Issues",
      markup.filterTab({ label: "Mine", count: 0, active: true }),
      markup.filterChip("Clear team filter") + markup.filterField({ id: "issues-filter" }),
    ),
  );
  expect(document.querySelector(".ds-tab[aria-pressed=true]")?.textContent).toBe("Mine0");
  expect(document.querySelector(".ds-chip")?.textContent).toBe("Clear team filter");
  expect(
    document.querySelector('input#issues-filter[type="search"]')?.getAttribute("aria-label"),
  ).toBe("Filter");
});

test("slash focuses the filter from the page and leaves text entry alone", () => {
  const window = new Window();
  const page = window.document;
  page.body.innerHTML = '<button>List</button><input id="other"><input id="filter">';
  const filter = page.querySelector<TestInput>("#filter")!;
  const other = page.querySelector<TestInput>("#other")!;
  Object.defineProperty(filter, "getClientRects", { value: () => [{ width: 100 }] });
  const dispose = focusFilterOnSlash(filter as unknown as HTMLInputElement);
  try {
    const slash = () =>
      new window.KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true });
    const first = slash();
    page.querySelector("button")!.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(page.activeElement).toBe(filter);
    other.focus();
    other.dispatchEvent(slash());
    expect(page.activeElement).toBe(other);
    dispose?.();
    page.querySelector("button")!.dispatchEvent(slash());
    expect(page.activeElement).toBe(other);
  } finally {
    dispose?.();
  }
});

test("settings controls retain native semantics, and chrome places actions before shortcuts", () => {
  const document = render(
    markup.settingsSection("Policy") +
      markup.settingsRow(
        { label: "Enabled", controlId: "enabled", hint: "Applies to new runs" },
        markup.settingsChoice({
          id: "enabled",
          label: "Enable",
          kind: "toggle",
          defaultChecked: true,
        }) +
          markup.settingsChoice({ label: "Auto", kind: "radio", name: "policy" }) +
          markup.settingsChoice({
            label: "Pinned",
            kind: "checkbox",
            defaultChecked: true,
            disabled: true,
          }),
      ) +
      markup.settingsFold({ label: "Advanced", value: "Manual" }, "<p>Details</p>") +
      markup.saveBar('<button type="submit">Save</button>') +
      markup.keyboardFooter({
        shortcuts: [
          ["⌘S", "Save"],
          ["?", "Help"],
        ],
      }),
  );
  expect(document.querySelector("label[for=enabled]")?.textContent).toBe("Enabled");
  expect(document.querySelector("#enabled-hint")?.textContent).toBe("Applies to new runs");
  expect(document.querySelector<TestInput>('input[role="switch"]')?.checked).toBe(true);
  expect(document.querySelector("input[type=radio]")?.getAttribute("name")).toBe("policy");
  expect(document.querySelector("input[type=checkbox][disabled][checked]")).not.toBeNull();
  expect(document.querySelector("details > summary")?.textContent).toBe("AdvancedManual");
  expect(document.querySelector(".ds-save-bar button")?.getAttribute("type")).toBe("submit");
  const footer = document.querySelector(".ds-save-bar + footer");
  expect([...footer!.querySelectorAll("kbd")].map((key) => key.textContent)).toEqual(["⌘S", "?"]);
});
