import { fullStatusFixture, openedView, pageData, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { StatusItemStart } from "../contract";
import { render } from "./render";

const CLIENT = 'Claude <img src=x onerror="alert(1)">';

function withOrigin(start?: StatusItemStart): FullStatus {
  const snapshot = fullStatusFixture();
  const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
  item.origin = { via: "mcp", proposedBy: "ada-gh", client: CLIENT };
  if (start) item.start = start;
  return snapshot;
}

function rendered(
  snapshot: FullStatus,
  id: string | null,
  issueViewMode?: "simple" | "detailed",
): Document {
  const content = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...(issueViewMode ? { issueViewMode } : {}),
    ...pageData(snapshot, { view: "issues", id }),
  }).content;
  const window = new Window();
  window.document.body.innerHTML = content;
  return window.document as unknown as Document;
}

describe("work added through MCP", () => {
  for (const mode of [undefined, "simple", "detailed"] as const)
    test(`the work item page names the proposer and the client as text (${mode ?? "default"} view)`, () => {
      const document = rendered(withOrigin(), "ENG-101", mode);
      const line = document.querySelector("[data-issue-origin]");
      expect(line?.textContent).toBe(`Added by ada-gh through \u201c${CLIENT}\u201d.`);
      expect(line?.querySelector("img")).toBeNull();
      expect(document.querySelector("img[onerror]")).toBeNull();
    });

  test("the work item page says a requested start waits for a person, then who started it", () => {
    const snapshot = withOrigin({ state: "requested", requestedAt: "2026-10-09T21:00:00.000Z" });
    snapshot.generatedAt = "2026-10-09T21:05:00.000Z";
    expect(rendered(snapshot, "ENG-101").querySelector("[data-issue-origin]")?.textContent).toBe(
      `Added by ada-gh through \u201c${CLIENT}\u201d. Start requested 5m ago, waiting for a person to start it.`,
    );
    const started = withOrigin({
      state: "started",
      owner: "bo-gh",
      startedAt: "2026-10-09T21:02:00.000Z",
    });
    started.generatedAt = "2026-10-09T21:05:00.000Z";
    expect(rendered(started, "ENG-101").querySelector("[data-issue-origin]")?.textContent).toBe(
      `Added by ada-gh through \u201c${CLIENT}\u201d. Started by bo-gh 3m ago.`,
    );
  });

  test("the list marks the row, with the proposer and client in its title text", () => {
    const document = rendered(withOrigin(), null);
    const row = document.querySelector('[data-issue-id="ENG-101"]');
    const mark = row?.querySelector("[data-issue-origin-mark]");
    expect(mark?.textContent).toBe("via MCP");
    expect(mark?.getAttribute("title")).toBe(`Added by ada-gh through \u201c${CLIENT}\u201d`);
    expect(document.querySelector("img[onerror]")).toBeNull();
    expect(document.querySelectorAll("[data-issue-origin-mark]")).toHaveLength(1);
  });

  test("work not added through MCP shows neither the line nor the mark", () => {
    const snapshot = fullStatusFixture();
    expect(rendered(snapshot, "ENG-101").querySelector("[data-issue-origin]")).toBeNull();
    expect(rendered(snapshot, null).querySelector("[data-issue-origin-mark]")).toBeNull();
  });
});
