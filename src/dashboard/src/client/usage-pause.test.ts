import {
  openedView,
  fullStatusFixture,
  issueResource,
  pageData,
  type FullStatus,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { parseIssueDetailResponse } from "../contract";
import { createExecutionControls } from "./execution-controls";
import { render } from "./render";
import { settleReactWork } from "./settle-react";
import { unmountReactRoots } from "./react-roots";

function pausedSnapshot(): FullStatus {
  const snapshot = fullStatusFixture();
  snapshot.runs = snapshot.runs.map((run) =>
    run.id === "r-102"
      ? {
          ...run,
          runner: "agentbox",
          usagePause: { agent: "Claude", resumeAt: "2026-10-21T18:00:00.000Z" },
        }
      : run,
  );
  snapshot.items = snapshot.items.map((item) =>
    item.id === "ENG-102"
      ? {
          ...item,
          usageWait: {
            agent: "Codex",
            until: "2026-12-01T20:20:28.000Z",
            checkedAt: "2026-11-28T23:58:00.000Z",
          },
        }
      : item,
  );
  return snapshot;
}

function runPage(snapshot: FullStatus): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, { view: "issues", id: "ENG-102" }),
  }).content;
}

describe("run page while the agent waits for its usage limit", () => {
  test("shows Paused · usage limit, the reset time and the place for Resume now and Stop", () => {
    const html = runPage(pausedSnapshot());
    expect(html).toContain("Paused · usage limit");
    expect(html).toContain("resumes at 2026-10-21 18:00 UTC");
    expect(html).toContain('<h2 id="usage-pause-heading">Paused</h2>');
    expect(html).toContain("Claude usage limit reached; resumes at 2026-10-21 18:00 UTC.");
    expect(html).toContain("At 18:00 Paws continues the item on runner agentbox.");
    expect(html.match(/id="execution-controls"/g)).toHaveLength(1);
    expect(html.indexOf('id="execution-controls"')).toBeGreaterThan(
      html.indexOf("usage-pause-heading"),
    );
  });

  test("shows one waiting line with the reset and check times", () => {
    const html = runPage(pausedSnapshot());
    expect(html.match(/data-usage-wait/g)).toHaveLength(1);
    expect(html).toContain(
      "Waiting for Codex: usage limit reached until Tue 1 Dec 20:20 UTC (checked 23:58)",
    );
  });

  test("a run without a pause renders as before", () => {
    const html = runPage(fullStatusFixture());
    expect(html).not.toContain("usage limit");
    expect(html).not.toContain("usage-pause");
    expect(html).not.toContain("data-usage-wait");
    expect(html).not.toContain("Waiting for");
    expect(html).toContain('id="execution-controls"');
  });

  test("the issue detail contract carries the pause and rejects a bad reset time", () => {
    const detail = () => JSON.parse(JSON.stringify(issueResource(pausedSnapshot(), "ENG-102")));
    const parsed = parseIssueDetailResponse(detail());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.runs.find((run) => run.id === "r-102")?.usagePause).toEqual({
      agent: "Claude",
      resumeAt: "2026-10-21T18:00:00.000Z",
    });
    expect(parsed.response.issue.usageWait?.checkedAt).toBe("2026-11-28T23:58:00.000Z");
    const broken = detail();
    broken.runs.find((run: { id: string }) => run.id === "r-102").usagePause.resumeAt = "soon";
    expect(parseIssueDetailResponse(broken).ok).toBe(false);
  });

  test("an item loaded without a pause, then at the same version with one, shows Resume now", async () => {
    const window = new Window({ url: "http://127.0.0.1:8787/dashboard/issues/ENG-102" });
    const names = ["window", "document", "location"] as const;
    const saved = names.map((name) => (globalThis as Record<string, unknown>)[name]);
    const realFetch = globalThis.fetch;
    for (const name of names)
      (globalThis as Record<string, unknown>)[name] =
        name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
    let actions = ["stop", "pause"];
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(url);
      return Response.json({ available: true, itemId: "ENG-102", actions });
    }) as unknown as typeof fetch;
    try {
      const controls = createExecutionControls(async () => {});
      const versioned = (snapshot: FullStatus) => ({
        ...snapshot,
        items: snapshot.items.map((item) =>
          item.id === "ENG-102" ? { ...item, version: 7 } : item,
        ),
      });
      const load = async (snapshot: FullStatus) => {
        window.document.body.innerHTML = runPage(versioned(snapshot));
        const element = window.document.querySelector("#execution-controls")!;
        controls.mount(element as unknown as HTMLElement, window.location.origin, "live");
        await settleReactWork();
        return element;
      };
      expect((await load(fullStatusFixture())).textContent).toContain("Pause item");
      actions = ["stop", "resume_now"];
      const paused = await load(pausedSnapshot());
      expect(paused.closest("section")?.className).toBe("usage-pause");
      expect(paused.textContent).toContain("Resume now");
      expect(paused.textContent).toContain("Stop");
      expect(asked).toEqual([
        "/api/execution-controls?itemId=ENG-102",
        "/api/execution-controls?itemId=ENG-102",
      ]);
    } finally {
      await unmountReactRoots();
      globalThis.fetch = realFetch;
      names.forEach((name, index) => {
        (globalThis as Record<string, unknown>)[name] = saved[index];
      });
      await window.happyDOM.close();
    }
  });
});
