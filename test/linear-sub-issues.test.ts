import { expect, test } from "bun:test";
import { createLinearTracker, subIssueId } from "../src/linear";

test.each(["started", "completed", "missing"])(
  "retries only read previously filed work (%s)",
  async (type) => {
    const id = subIssueId("remaining", 0);
    const calls: string[] = [];
    const tracker = createLinearTracker({
      async query(text) {
        calls.push(text);
        return { issues: { nodes: type === "missing" ? [] : [{ id, state: { type } }] } };
      },
    });
    for (let i = 0; i < 2; i++)
      expect((await tracker.existingIssueIds([id])).get(id)).toEqual(
        type === "missing" ? undefined : { completed: type === "completed" },
      );
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call).toMatch(/^query IssueClosures/);
    expect(tracker).not.toHaveProperty("createSubIssues");
  },
);
