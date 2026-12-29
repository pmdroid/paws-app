import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fullStatusFixture, issueList } from "../../test/fixtures";
import { IssueBrowser } from "./issue-browser";
import { createIssueStart, renderIssueStart, renderStarted } from "./issue-start";
import type { createNewWork } from "./new-work";
import { unmountReactRoots } from "./react-roots";
import { issueStatusText } from "./render";
import { ISSUE_START_PANEL } from "./work-panel";

const WIDGETS = {
  source: "widget-board",
  label: "Widget Board",
  hint: "Enter an issue key.",
  example: "WID-12",
};
const NOTES = {
  source: "garden-notes",
  label: "Garden <Notes>",
  hint: "Enter the number of a note.",
  example: "note 24",
};

describe("the panel's markup", () => {
  test("one tracker is named by the field, with its own hint and example", () => {
    const html = renderIssueStart([WIDGETS]);
    expect(html).toContain("Widget Board issue");
    expect(html).toContain("Enter an issue key.");
    expect(html).toContain('placeholder="WID-12"');
    expect(html).not.toContain("<select");
  });

  test("several trackers are a choice first, with escaped names", () => {
    const html = renderIssueStart([WIDGETS, NOTES]);
    expect(html.indexOf("<select")).toBeLessThan(html.indexOf('name="target"'));
    expect(html).toContain('<option value="garden-notes">Garden &lt;Notes&gt;</option>');
  });

  test("started work links to the tracker by its name, and only over https", () => {
    expect(
      renderStarted({ url: "https://widgets.example.test/WID-12", label: "Widget Board" }),
    ).toContain(">Open in Widget Board</a>");
    expect(renderStarted({ url: "javascript:alert(1)", label: "Widget Board" })).toBe(
      "Work started.",
    );
    expect(renderStarted({ url: null, label: "Widget Board" })).toBe("Work started.");
    expect(renderStarted({ existing: "/dashboard/issues/WID-12" })).toContain(
      '<a href="/dashboard/issues/WID-12">Open the work</a>',
    );
  });
});

describe("the panel in the page", () => {
  const names = ["window", "document", "location", "FormData", "HTMLSelectElement"] as const;
  const kept = new Map<string, PropertyDescriptor | undefined>();
  let page: Window;

  beforeEach(() => {
    page = new Window({ url: "https://paws.example.test/dashboard/" });
    for (const name of names) {
      kept.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, {
        value: name === "window" ? page : page[name],
        configurable: true,
        writable: true,
      });
    }
  });

  afterEach(async () => {
    await unmountReactRoots();
    for (const [name, value] of kept)
      if (value) Object.defineProperty(globalThis, name, value);
      else Reflect.deleteProperty(globalThis, name);
    await page.happyDOM.close();
  });

  async function mounted(trackers: unknown[], answer: () => Response) {
    const sent: unknown[] = [];
    const fetched = spyOn(globalThis, "fetch").mockImplementation((async (
      _path: string,
      init?: RequestInit,
    ) => {
      if (init?.method !== "POST") return Response.json({ trackers });
      sent.push(JSON.parse(String(init.body)));
      return answer();
    }) as typeof fetch);
    let reloads = 0;
    const root = page.document.createElement("section") as unknown as HTMLElement;
    page.document.body.append(root as never);
    createIssueStart(async () => {
      reloads += 1;
    }).mount(root, "https://paws.example.test/", "live");
    await Bun.sleep(0);
    await Bun.sleep(0);
    const submit = async (target: string) => {
      root.querySelector<HTMLInputElement>("[name=target]")!.value = target;
      root
        .querySelector("form")!
        .dispatchEvent(new page.Event("submit", { bubbles: true, cancelable: true }) as never);
      await Bun.sleep(5);
    };
    return { root, sent, submit, reloads: () => reloads, restore: () => fetched.mockRestore() };
  }

  test("stays hidden while no connected tracker can start work", async () => {
    const { root, restore } = await mounted([], () => Response.json({}));
    restore();
    expect(root.hidden).toBe(true);
    expect(root.querySelector("form")).toBeNull();
  });

  test("the Issues page offers the panel once a tracker can start work", async () => {
    const small = globalThis.matchMedia;
    globalThis.matchMedia = (() => ({ matches: false })) as unknown as typeof matchMedia;
    page.document.body.innerHTML = renderToStaticMarkup(
      createElement(IssueBrowser, {
        list: issueList(fullStatusFixture()),
        newWork: { saved: [] } as unknown as ReturnType<typeof createNewWork>,
        viewer: null,
        local: false,
        reload: async () => {},
        search: "",
        savedOwner: "all",
        open: () => {},
        updateSearch: () => {},
        describe: issueStatusText,
      }),
    );
    globalThis.matchMedia = small;
    const button = page.document.querySelector(`[popovertarget="${ISSUE_START_PANEL}"]`)!;
    expect(button.hasAttribute("hidden")).toBe(true);
    const { root, restore } = await mounted([WIDGETS], () => Response.json({}));
    restore();
    expect(button.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector(`#${ISSUE_START_PANEL}`)).not.toBeNull();
  });

  test("the chosen tracker sets the hint and is sent with the issue", async () => {
    const { root, sent, submit, reloads, restore } = await mounted([WIDGETS, NOTES], () =>
      Response.json({ id: "one", url: "https://notes.example.test/24", label: "Garden Notes" }),
    );
    const choice = root.querySelector<HTMLSelectElement>("[name=source]")!;
    choice.value = NOTES.source;
    choice.dispatchEvent(new page.Event("change", { bubbles: true }) as never);
    expect(root.textContent).toContain(NOTES.hint);
    expect(root.textContent).not.toContain(WIDGETS.hint);
    await submit("note 24");
    restore();
    expect(sent).toEqual([{ source: "garden-notes", target: "note 24" }]);
    expect(root.textContent).toContain("Open in Garden Notes");
    expect(reloads()).toBe(1);
  });

  test("a refusal shows its reason and keeps what the person entered", async () => {
    const reason = "Widget Board is not connected. Connect it in Settings, then try again.";
    const { root, submit, reloads, restore } = await mounted([WIDGETS], () =>
      Response.json({ error: reason }, { status: 409 }),
    );
    await submit("WID-12");
    restore();
    expect(root.textContent).toContain(reason);
    expect(root.querySelector<HTMLInputElement>("[name=target]")!.value).toBe("WID-12");
    expect(reloads()).toBe(0);
  });
});
