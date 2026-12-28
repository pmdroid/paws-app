import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { bundledAgents, sampleAgent, showAgents } from "../../../../test/installed-agents-fixture";
import { fullStatusFixture, issueList } from "../../test/fixtures";
import type { IssueListItem } from "../contract";
import { pastAgentName } from "./agents";
import { doingLabel } from "./doing";
import { IssueBrowser } from "./issue-browser";
import type { createNewWork } from "./new-work";
import { issueStatusText } from "./render";
import { settleReactWork } from "./settle-react";

const realFetch = globalThis.fetch;
const realMatchMedia = globalThis.matchMedia;
beforeEach(() => {
  globalThis.matchMedia = (() => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof matchMedia;
});

afterEach(async () => {
  await showAgents([]);
  globalThis.matchMedia = realMatchMedia;
  globalThis.fetch = realFetch;
});

const issue = (id: string, title: string, agent: string): IssueListItem => ({
  id,
  title,
  agent,
  state: "queued",
  project: null,
  blockers: [],
});
const rows = [
  issue("ENG-1", "Written by Claude", "claude"),
  issue("ENG-2", "Written by the added agent", sampleAgent.id),
];
const browser = (
  search: string,
  updateSearch: (next: string) => void = () => {},
  issues: IssueListItem[] = rows,
) => {
  const list = { ...issueList(fullStatusFixture()), issues };
  return (
    <IssueBrowser
      list={list}
      newWork={{ saved: [] } as unknown as ReturnType<typeof createNewWork>}
      viewer={null}
      local={false}
      reload={async () => {}}
      search={search}
      savedOwner="all"
      open={() => {}}
      updateSearch={updateSearch}
      describe={issueStatusText}
    />
  );
};
const shown = (search: string) => {
  const page = renderToStaticMarkup(browser(search));
  return ["Written by Claude", "Written by the added agent"].filter((title) =>
    page.includes(title),
  );
};

test("past work shows an agent's label while it is installed, and its ID otherwise", async () => {
  expect(pastAgentName(sampleAgent.id)).toBe(sampleAgent.id);
  await showAgents([sampleAgent]);
  expect(pastAgentName(sampleAgent.id)).toBe(sampleAgent.label);
  expect(pastAgentName("codex")).toBe("codex");
  const doing = {
    kind: "paused" as const,
    agent: sampleAgent.id,
    until: "2026-01-02T10:00:00.000Z",
    runners: [],
  };
  expect(doingLabel({ state: "running", doing } as never)).toBe(
    `Paused: ${sampleAgent.label} usage limit until 10:00 UTC`,
  );
});

test("a saved link filters issues by an agent's ID or label", async () => {
  expect(shown("?agent=claude")).toEqual(["Written by Claude"]);
  await showAgents([...bundledAgents, sampleAgent]);
  expect(shown("?agent=claude")).toEqual(["Written by Claude"]);
  expect(shown("?agent=Claude")).toEqual(["Written by Claude"]);
  expect(shown(`?agent=${sampleAgent.id}`)).toEqual(["Written by the added agent"]);
  expect(shown("")).toHaveLength(2);
});

test("a new filter link keeps an added agent's ID, so it still works after the agent is gone", async () => {
  await showAgents([sampleAgent]);
  const window = new Window({ url: "http://localhost/issues" });
  const names = ["window", "document", "HTMLElement", "Element", "Node", "localStorage"] as const;
  const saved = names.map((name) => [name, Reflect.get(globalThis, name)] as const);
  for (const name of names)
    Reflect.set(globalThis, name, name === "window" ? window : window[name]);
  const container = window.document.createElement("div");
  window.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  try {
    let link = "";
    for (const listed of [rows, []]) {
      const view = browser(`?agent=${sampleAgent.id}`, (next) => (link = next), listed);
      flushSync(() => root.render(<div key={listed.length}>{view}</div>));
      const filters = [...container.querySelectorAll("button")].find((entry) =>
        entry.textContent.trim().startsWith("Filter"),
      )!;
      flushSync(() => filters.click());
      const select = [...container.querySelectorAll("label")]
        .find((label) => label.textContent.startsWith("Agent"))!
        .querySelector("select")!;
      expect(select.value).toBe(sampleAgent.label);
      const tab = [...container.querySelectorAll("button")].find((button) =>
        button.textContent.startsWith("Finished"),
      )!;
      flushSync(() => tab.click());
      expect(new URLSearchParams(link).get("agent")).toBe(sampleAgent.id);
    }
  } finally {
    flushSync(() => root.unmount());
    await settleReactWork();
    for (const [name, value] of saved) Reflect.set(globalThis, name, value);
    await window.happyDOM.close();
  }
});
