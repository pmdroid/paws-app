import { openedView, fullStatusFixture, pageData, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import type { StatusStateTimes } from "../contract";
import { render } from "./render";
import type { Route } from "./route";
import { hoursLabel, itemAgeLine } from "./state-times";

const MIN = 60_000;
const SINCE = "2026-10-09T19:00:00.000Z";

function times(states: Record<string, number>, current: string | null): StatusStateTimes {
  const total = Object.values(states).reduce((sum, minutes) => sum + minutes, 0);
  return {
    since: SINCE,
    until: new Date(Date.parse(SINCE) + total * MIN).toISOString(),
    current,
    states: Object.entries(states).map(([state, minutes]) => ({ state, ms: minutes * MIN })),
  };
}

function view(snapshot: FullStatus, route: Route): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, route),
  }).content;
}

describe("time in each state", () => {
  test("History retains every recorded state, labelled with its minutes", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
    item.stateTimes = times(
      { queued: 89, running: 182, recovering: 187, awaiting_input: 48, merge_queue: 73 },
      "merge_queue",
    );
    const html = view(snapshot, { view: "issues", id: "ENG-101" });
    const start = html.indexOf('class="state-times issue-line-section"');
    const section = html.slice(start, html.indexOf("</section>", start));

    expect(section).toContain("Time in each state");
    expect(section).toContain("9 h 39 min since delegation");
    const rows = [
      ...section.matchAll(
        /role="listitem"[^]*?<span><\/span><span>([^<]+)[^]*?class="issue-line-end">([^<]+)</g,
      ),
    ].map(([, state, minutes]) => [state!.trim(), minutes]);
    expect(rows).toEqual([
      ["queued", "89 min"],
      ["running", "182 min"],
      ["recovering", "187 min"],
      ["awaiting input", "48 min"],
      ["merge queue", "73 min"],
    ]);
    expect(section).toContain('merge queue <span class="issue-meta">· current</span>');
    expect(html.indexOf("state-times-heading")).toBeGreaterThan(html.indexOf("activity-heading"));
  });

  test("the rail scales its three bars to the recorded durations", () => {
    const snapshot = fullStatusFixture();
    snapshot.items.find((entry) => entry.id === "ENG-101")!.stateTimes = times(
      { queued: 10, running: 30, verifying: 15 },
      "running",
    );
    const rail = view(snapshot, { view: "issues", id: "ENG-101" }).split(
      '<aside class="issue-rail"',
    )[1]!;
    const bars = [
      ...rail.matchAll(
        /<dt>([^<]+)<\/dt><dd><span class="issue-time-bar"[^>]*>(.*?)<\/span>([^<]+)<\/dd>/g,
      ),
    ];
    expect(
      bars.map(([, label, segments, value]) => [
        label,
        segments!.match(/data-filled/g)?.length,
        value,
      ]),
    ).toEqual([
      ["Working", 5, "30 min"],
      ["Closeout", 3, "15 min"],
      ["Queue", 2, "10 min"],
    ]);
  });

  test("an item without state times has no bar", () => {
    expect(view(fullStatusFixture(), { view: "issues", id: "ENG-101" })).not.toContain(
      "state-times",
    );
  });

  test("the overview shows each open item's age and its biggest waiting state", () => {
    const snapshot = fullStatusFixture();
    const working = snapshot.items.find(
      (entry) => entry.state === "running" && !entry.blockers.length,
    )!;
    working.stateTimes = times({ queued: 20, running: 50, recovering: 120 }, "running");
    const asking = snapshot.items.find((entry) => entry.state === "awaiting_input")!;
    asking.stateTimes = times({ queued: 5, running: 30, awaiting_input: 45 }, "awaiting_input");
    const html = view(snapshot, { view: "overview" });

    expect(html).toContain("3 h 10 min · 2 h recovering");
    expect(html).toContain("1 h 20 min · 45 min awaiting input");
  });

  test("the biggest waiting state skips running and verifying, and a finished item has no age", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items[0]!;
    item.stateTimes = times({ running: 300, verifying: 60, queued: 2 }, "verifying");
    expect(itemAgeLine(item)).toBe("6 h 2 min · 2 min queued");
    item.stateTimes = times({ running: 30 }, "running");
    expect(itemAgeLine(item)).toBe("30 min");
    item.stateTimes = times({ running: 30, merge_queue: 10 }, null);
    expect(itemAgeLine(item)).toBeNull();
    expect(hoursLabel(2 * 60 * MIN)).toBe("2 h");
  });

  test("the issues list shows the age too", () => {
    const snapshot = fullStatusFixture();
    snapshot.items.find((entry) => entry.id === "ENG-101")!.stateTimes = times(
      { queued: 111, running: 60, merge_queue: 24 },
      "merge_queue",
    );
    const html = view(snapshot, { view: "issues", id: null });
    expect(html).toContain("3 h 15 min · 1 h 51 min queued");
  });

  test("the last 24 hours: merged count, median, p90 and the average per state", () => {
    const snapshot = fullStatusFixture();
    snapshot.mergedTimes = {
      since: "2026-10-08T22:15:00.000Z",
      merged: 19,
      medianMs: 602 * MIN,
      p90Ms: 840 * MIN,
      states: [
        { state: "recovering", ms: 187 * MIN },
        { state: "running", ms: 182 * MIN },
        { state: "queued", ms: 89 * MIN },
      ],
    };
    const html = view(snapshot, { view: "overview" });
    const section = html.slice(html.indexOf("merged-times-heading"));
    expect(section).toContain("Last 24 hours");
    expect(section).toContain("19 merged · median 10 h 2 min · p90 14 h from start to merge");
    const rows = [
      ...section.matchAll(/<tr data-state="([a-z_]+)">.*?<\/i>([^<]+)<\/td><td>([^<]+)</g),
    ].map(([, , name, minutes]) => [name, minutes]);
    expect(rows).toEqual([
      ["recovering", "187 min"],
      ["running", "182 min"],
      ["queued", "89 min"],
    ]);
  });

  test("no 24-hour section while nothing merged", () => {
    expect(view(fullStatusFixture(), { view: "overview" })).not.toContain("Last 24 hours");
  });
});
