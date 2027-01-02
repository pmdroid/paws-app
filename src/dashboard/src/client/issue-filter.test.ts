import { expect, test } from "bun:test";
import screens from "../../../../test/dashboard-screens/overview";
import type { OverviewResponse } from "../contract";
import { conversations } from "./inbox";
import { issueLane } from "./issue-filter";
import { workLanes } from "./overview-view";
import { isAt } from "../work-place";

const api: Record<string, unknown> = screens.find(({ name }) => name === "issues-board")!.api;
const overview = api["/api/overview"] as OverviewResponse;

test("queued work is in progress while its issue VM starts, and waits without one", () => {
  const lanes = { "PAW-289": "active", "PAW-292": "waiting", "PAW-288": "waiting" } as const;
  for (const [id, lane] of Object.entries(lanes)) {
    const item = overview.issues.find((issue) => issue.id === id)!;
    expect(isAt(item, "slot")).toBe(true);
    expect(issueLane(item)).toBe(lane);
    const shown = workLanes(overview).filter(({ rows }) => rows.includes(id));
    expect(shown.map((one) => one.id)).toEqual([lane]);
  }
});

test("the Overview inbox lists no queued work, whether its issue VM starts or it waits", () => {
  const listed = conversations(overview).map(({ id }) => id);
  expect(listed.length).toBeGreaterThan(0);
  for (const id of ["PAW-289", "PAW-292", "PAW-288"]) expect(listed).not.toContain(id);
});
