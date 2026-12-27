import { expect, test } from "bun:test";
import { createFakeTracker, createLinearTracker, type LinearClient } from "../src/linear";

test("the fake tracker skips a canceled status for an issue someone already moved", async () => {
  const tracker = createFakeTracker();
  tracker.issueStateTypes.set("moved", "backlog");
  await tracker.setStatus({ linearIssueId: "moved", stateType: "canceled" });
  expect(tracker.statuses).toEqual([]);
  await tracker.setStatus({ linearIssueId: "moved", stateType: "completed" });
  expect(tracker.statuses).toEqual([{ linearIssueId: "moved", stateType: "completed" }]);
});

function statesClient(current: string, calls: string[]): LinearClient {
  return {
    async query(query) {
      calls.push(query);
      if (query.includes("IssueStates"))
        return {
          issue: {
            state: { type: current },
            team: {
              states: {
                nodes: [
                  { id: "st_done", name: "Done", type: "completed" },
                  { id: "st_canceled", name: "Canceled", type: "canceled" },
                ],
              },
            },
          },
        };
      return { issueUpdate: { success: true } };
    },
  };
}

test("canceled moves only a started issue; completed stays unconditional", async () => {
  for (const current of ["unstarted", "backlog", "completed", "canceled"]) {
    const calls: string[] = [];
    await createLinearTracker(statesClient(current, calls)).setStatus({
      linearIssueId: "a",
      stateType: "canceled",
    });
    expect(calls.some((query) => query.includes("issueUpdate"))).toBe(false);
  }
  const started: string[] = [];
  await createLinearTracker(statesClient("started", started)).setStatus({
    linearIssueId: "a",
    stateType: "canceled",
  });
  expect(started.some((query) => query.includes("issueUpdate"))).toBe(true);
  const done: string[] = [];
  await createLinearTracker(statesClient("backlog", done)).setStatus({
    linearIssueId: "a",
    stateType: "completed",
  });
  expect(done.some((query) => query.includes("issueUpdate"))).toBe(true);
});
