import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createExecutionControls } from "./execution-controls";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

const ORIGIN = "http://127.0.0.1:8787";
const realFetch = globalThis.fetch;
const realLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
let asked: string[] = [];
let answer: { available: boolean; itemId: string; actions: string[] };

beforeEach(() => {
  asked = [];
  answer = { available: true, itemId: "", actions: [] };
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { origin: ORIGIN },
  });
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return Response.json(answer);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realLocation) Object.defineProperty(globalThis, "location", realLocation);
  else delete (globalThis as { location?: unknown }).location;
});

/** The controls only paint a visible root, so a hidden stand-in carries the item's data. */
function root(item: string, data: Record<string, string> = {}) {
  return { dataset: { item, ...data }, hidden: true } as unknown as HTMLElement;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("finished items are not asked about, and a cached no is asked again only for a new version", async () => {
  const controls = createExecutionControls(async () => {});
  const mount = (element: HTMLElement) => controls.mount(element, ORIGIN, "live");

  mount(root("merged", { version: "4", noControls: "" }));
  mount(root("cancelled", { version: "9", noControls: "" }));
  await settle();
  expect(asked).toEqual([]);

  mount(root("theirs", { version: "2" }));
  await settle();
  expect(asked).toEqual(["/api/execution-controls?itemId=theirs"]);
  mount(root("theirs", { version: "2" }));
  mount(root("other", { version: "1" }));
  await settle();
  mount(root("theirs", { version: "2" }));
  await settle();
  expect(asked).toEqual([
    "/api/execution-controls?itemId=theirs",
    "/api/execution-controls?itemId=other",
  ]);

  mount(root("theirs", { version: "3" }));
  await settle();
  expect(asked.at(-1)).toBe("/api/execution-controls?itemId=theirs");
  expect(asked).toHaveLength(3);
});

test("an item without a version, or whose controls are not ready, is asked on every mount", async () => {
  const controls = createExecutionControls(async () => {});
  const mount = (element: HTMLElement) => controls.mount(element, ORIGIN, "live");
  mount(root("unversioned"));
  await settle();
  mount(root("unversioned"));
  await settle();
  answer = { available: false, itemId: "starting", actions: [] };
  mount(root("starting", { version: "5" }));
  await settle();
  mount(root("starting", { version: "5" }));
  await settle();
  expect(asked).toEqual([
    "/api/execution-controls?itemId=unversioned",
    "/api/execution-controls?itemId=unversioned",
    "/api/execution-controls?itemId=starting",
    "/api/execution-controls?itemId=starting",
  ]);
});

test("Stop names the delegation and version on screen, and a new delegation closes the open confirmation", async () => {
  const window = new Window({ url: `${ORIGIN}/dashboard/issues/ENG-7` });
  // `location` is already this origin's stand-in.
  const names = ["window", "document"] as const;
  const saved = names.map((name) => (globalThis as Record<string, unknown>)[name]);
  for (const name of names)
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  const posted: unknown[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ applied: true });
    }
    asked.push(url);
    return Response.json({ available: true, itemId: "ENG-7", actions: ["stop", "pause"] });
  }) as unknown as typeof fetch;
  try {
    const controls = createExecutionControls(async () => {});
    const show = async (workItem: string, version: string) => {
      window.document.body.innerHTML = `<div id="execution-controls" data-item="ENG-7" data-work-item="${workItem}" data-version="${version}" hidden></div>`;
      const element = window.document.querySelector("#execution-controls")!;
      controls.mount(element as unknown as HTMLElement, ORIGIN, "live");
      await settleReactWork();
      return element;
    };
    let element = await show("item-a", "3");
    const details = element.querySelector("details")!;
    details.setAttribute("open", "");
    details.dispatchEvent(new window.Event("toggle"));
    // Delegated again: same issue key, another item. The open confirmation is not carried over.
    element = await show("item-b", "1");
    expect(element.querySelector("details")?.hasAttribute("open")).toBe(false);
    (element.querySelector('[data-control="stop"]') as unknown as HTMLButtonElement).click();
    await settleReactWork();
    expect(posted).toEqual([{ itemId: "ENG-7", action: "stop", workItemId: "item-b", version: 1 }]);
  } finally {
    await unmountReactRoots();
    names.forEach((name, index) => {
      (globalThis as Record<string, unknown>)[name] = saved[index];
    });
    await window.happyDOM.close();
  }
});
