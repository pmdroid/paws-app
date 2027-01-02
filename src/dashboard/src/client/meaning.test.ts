import { expect, test } from "bun:test";
import { fullStatusFixture, pageData, workStatus } from "../../test/fixtures";
import { MEANINGS, type Means } from "../contract";
import { issueFilterFromSearch, issueRowMatches, render } from "./render";
import { LANES, MEANING, laneOf, statusText } from "./meaning";
import { workLanes } from "./overview-view";

const LANE: Record<Means, (typeof LANES)[number][1]> = {
  ...{ not_started: "Backlog", waiting: "Waiting", working: "In progress", person: "Needs you" },
  ...{ failed: "Needs you", paused: "Paused", done: "Done", cancelled: "Cancelled" },
  unknown: "In progress",
};
const name = (lane: string) => LANES.find(([id]) => id === lane)?.[1];

test("each meaning has one lane, and the same one in the list, the board and the filter", () => {
  const snapshot = fullStatusFixture();
  const base = snapshot.items[0]!;
  snapshot.questions = [];
  snapshot.items = MEANINGS.map((means) => ({
    ...{ ...base, id: means, status: workStatus({ means, line: `Says ${means}` }) },
  }));
  const data = pageData(snapshot, { view: "issues", id: null });
  const html = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    showCancelled: true,
  }).content;
  const lanes = workLanes(data.overview);
  for (const means of MEANINGS) {
    const lane = laneOf({ means });
    expect(name(lane)).toBe(LANE[means]);
    expect(lanes.filter(({ rows }) => rows.includes(means)).map((one) => one.name)).toEqual([
      LANE[means],
    ]);
    const row = new RegExp(`data-issue-state="([^"]+)" data-issue-id="${means}"`).exec(html);
    expect(row?.[1]).toBe(lane);
    for (const [state] of LANES) {
      const filter = issueFilterFromSearch(`?state=${state}`);
      expect(filter.state).toBe(state);
      expect(issueRowMatches({ state: row![1]!, project: undefined }, filter)).toBe(state === lane);
    }
  }
});

test("the list hides cancelled work and its tab until the setting is on", () => {
  const snapshot = fullStatusFixture();
  const base = snapshot.items[0]!;
  snapshot.items = (["done", "cancelled"] as const).map((means) => ({
    ...{ ...base, id: means, status: workStatus({ means, line: means }) },
  }));
  const data = pageData(snapshot, { view: "issues", id: null });
  const html = (showCancelled?: boolean) =>
    render({
      ...{ phase: "ready", error: null, engineUrl: null, ...data },
      ...(showCancelled === undefined ? {} : { showCancelled }),
    }).content;
  const marks = ['data-issue-id="cancelled"', 'data-issue-filter="cancelled"'];
  for (const mark of marks) {
    expect(html()).not.toContain(mark);
    expect(html(true)).toContain(mark);
  }
  expect(html()).toContain('data-issue-state="done" data-issue-id="done"');
});

test("a silent step is marked beside work that goes on, and not twice when it is the headline", () => {
  const at = { line: "Running" };
  expect(statusText(workStatus({ ...at, means: "working", silent: 2 }))).toBe(
    "Running · 2 steps give no sign",
  );
  expect(statusText(workStatus({ ...at, means: "unknown", silent: 1 }))).toBe("Running");
  expect(MEANING.unknown).toMatchObject({ label: "No sign", tone: "warn" });
});
