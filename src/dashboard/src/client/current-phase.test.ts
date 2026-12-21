import { fullStatusFixture, openedView, pageData, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import type { StatusCurrentPhase } from "../contract";
import { phaseElapsed, phaseLine, phaseTiming } from "./current-phase";
import { render, type RenderModel } from "./render";
import type { Route } from "./route";

const AT = "2026-10-09T22:15:00.000Z";

function phase(patch: Partial<StatusCurrentPhase> = {}): StatusCurrentPhase {
  return {
    code: "closeout.test_slot_wait",
    text: "Waiting for a test slot on hetzner-01",
    kind: "waiting",
    since: "2026-10-09T21:24:00.000Z",
    lastSignalAt: "2026-10-09T21:24:00.000Z",
    ...patch,
  };
}

function snapshotWith(id: string, value: StatusCurrentPhase): FullStatus {
  const snapshot = fullStatusFixture();
  const item = snapshot.items.find((entry) => entry.id === id)!;
  item.currentPhase = value;
  return snapshot;
}

function page(snapshot: FullStatus, route: Route): string {
  const model: RenderModel = {
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, route),
  };
  return render(model).content;
}

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

describe("phase timing", () => {
  test("counts whole minutes and hours from generatedAt, never below zero", () => {
    expect(phaseElapsed(59_000)).toBe("under 1 min");
    expect(phaseElapsed(60_000)).toBe("1 min");
    expect(phaseElapsed(51 * 60_000 + 59_000)).toBe("51 min");
    expect(phaseElapsed(60 * 60_000)).toBe("1 h");
    expect(phaseElapsed(125 * 60_000)).toBe("2 h 5 min");
    expect(phaseElapsed(-5_000)).toBe("under 1 min");
  });

  test("a fake clock crossing a minute, an hour and UTC midnight keeps the original start", () => {
    const value = phase({ since: "2026-12-13T23:48:00.000Z", lastSignalAt: null });
    expect(phaseTiming(value, "2026-12-13T23:48:40.000Z")).toEqual({
      start: "since 23:48 UTC",
      elapsed: "under 1 min",
      lastUpdate: null,
    });
    expect(phaseTiming(value, "2026-12-13T23:49:00.000Z").elapsed).toBe("1 min");
    expect(phaseTiming(value, "2026-12-14T00:48:00.000Z")).toEqual({
      start: "since Dec 13, 23:48 UTC",
      elapsed: "1 h",
      lastUpdate: null,
    });
    expect(phaseLine(value, "2026-12-14T02:05:00.000Z")).toBe(
      "Waiting for a test slot on hetzner-01 since Dec 13, 23:48 UTC (2 h 17 min)",
    );
  });

  test("unknown start, inactive outcomes and old evidence say what is known", () => {
    expect(phaseLine(phase({ since: null, lastSignalAt: null }), AT)).toBe(
      "Waiting for a test slot on hetzner-01 start time unknown",
    );
    expect(phaseTiming(phase({ kind: "inactive", text: "Merged into main" }), AT)).toEqual({
      start: "at 21:24 UTC",
      elapsed: null,
      lastUpdate: "last update 51 min ago",
    });
    const quiet = phase({ kind: "working", text: "Preparing starting commit" });
    expect(phaseTiming({ ...quiet, lastSignalAt: "2026-10-09T21:50:00.000Z" }, AT).lastUpdate).toBe(
      null,
    );
    expect(phaseLine(quiet, AT)).toBe(
      "Preparing starting commit since 21:24 UTC (51 min) · last update 51 min ago",
    );
    expect(
      phaseTiming(phase({ kind: "unknown", since: null, lastSignalAt: "2026-10-09T22:10:00Z" }), AT)
        .lastUpdate,
    ).toBe("last update 5 min ago");
  });
});

describe("current phase on the dashboard", () => {
  const slot = phase({ lastSignalAt: "2026-10-09T22:14:00.000Z" });

  test("the Issues row puts the host line first with its start and elapsed time", () => {
    const snapshot = snapshotWith("ENG-102", slot);
    snapshot.items.find((entry) => entry.id === "ENG-102")!.doing = {
      kind: "running",
      runners: ["old-box"],
      since: null,
      stalled: true,
    };
    const html = page(snapshot, { view: "issues", id: null });
    const start = html.indexOf('data-issue-id="ENG-102"');
    const row = html.slice(start, html.indexOf('class="issue-age"', start));
    expect(text(row)).toContain("Waiting for a test slot on hetzner-01 since 21:24 UTC · 51 min");
    expect(row).toContain('<time datetime="2026-10-09T21:24:00.000Z"');
    expect(row).toContain("October 9, 2026");
    expect(row).not.toContain("Running on old-box");
    expect(row).not.toContain("No live work");
    expect(row).not.toContain('aria-label="Stopped"');
  });

  test("Overview, the issue page and the merge queue show the same start", () => {
    const overview = page(snapshotWith("ENG-102", slot), { view: "overview" });
    const row = overview
      .slice(overview.indexOf('data-overview-open="ENG-102"'))
      .split("ds-row")[0]!;
    expect(text(row)).toContain("Waiting for a test slot on hetzner-01");
    expect(row).toContain('title="Waiting for a test slot on hetzner-01 since 21:24 UTC (51 min)"');
    expect(row).toMatch(/class="overview-age"[^>]*>51m</);

    const detail = page(snapshotWith("ENG-102", slot), { view: "issues", id: "ENG-102" });
    const lede = detail.slice(
      detail.indexOf("<p", detail.indexOf('class="journey"')),
      detail.indexOf("<ol"),
    );
    expect(text(lede)).toBe("Waiting for a test slot on hetzner-01 since 21:24 UTC (51 min)");
    expect(detail.indexOf("data-current-phase")).toBeLessThan(detail.indexOf("journey-stepper"));
    expect(detail).not.toContain("waiting 51 min");

    const merging = phase({ text: "Rebasing onto main", kind: "working" });
    const queue = page(snapshotWith("ENG-101", merging), { view: "mergeQueue" });
    expect(text(queue)).toContain("Rebasing onto main since 21:24 UTC (51 min)");
  });

  test("escapes host text and keeps the old line when the phase is absent", () => {
    const hostile = phase({ text: `Running "lint" & <script>alert(1)</script> on a<b>` });
    const html = page(snapshotWith("ENG-102", hostile), { view: "issues", id: null });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("Running &quot;lint&quot; &amp; &lt;script&gt;");
    const old = page(fullStatusFixture(), { view: "issues", id: null });
    expect(old).not.toContain("data-current-phase");
    expect(old).not.toContain('class="phase-time"');
  });

  test("a changed phase in the same state replaces the earlier line on the next read", () => {
    const first = page(snapshotWith("ENG-102", slot), { view: "overview" });
    const running = phase({
      text: "Running tests on hetzner-01",
      kind: "working",
      since: "2026-10-09T22:13:00.000Z",
    });
    const next = page(snapshotWith("ENG-102", running), { view: "overview" });
    expect(text(first)).toContain("Waiting for a test slot");
    expect(text(next)).toContain("Running tests on hetzner-01");
    expect(next).toContain('title="Running tests on hetzner-01 since 22:13 UTC (2 min)');
    expect(text(next)).not.toContain("Waiting for a test slot");
  });
});
