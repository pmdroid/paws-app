import { expect, test } from "bun:test";
import { createLinearTracker } from "../src/linear";

function tracker(labels: unknown, childLabels: unknown) {
  const queries: string[] = [];
  const linear = createLinearTracker({
    async query(document: string) {
      queries.push(document);
      return {
        issue: {
          id: "issue",
          identifier: "PAS-1",
          title: "Issue",
          description: null,
          team: { id: "team" },
          project: null,
          ...(labels === undefined ? {} : { labels }),
          assignee: null,
          priority: 0,
          state: { type: "unstarted" },
          children: {
            nodes: [
              {
                id: "child",
                identifier: "PAS-2",
                title: "Child",
                team: { id: "team" },
                project: null,
                ...(childLabels === undefined ? {} : { labels: childLabels }),
                assignee: null,
                priority: 0,
                state: { type: "unstarted" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    },
  });
  return { linear, queries };
}

test("an issue snapshot reads each issue's label names", async () => {
  const { linear, queries } = tracker(
    { nodes: [{ name: "needs deploy" }, { name: " " }, { name: "Backend" }] },
    { nodes: [] },
  );
  const snapshot = await linear.loadEpic("issue");
  expect(snapshot.labels).toEqual(["needs deploy", "Backend"]);
  expect(snapshot.subIssues[0]?.labels).toEqual([]);
  expect(queries[0]).toContain("labels(first: 100) { nodes { name } }");
});

test("a snapshot that left labels out has none to store", async () => {
  const { linear } = tracker(undefined, undefined);
  const snapshot = await linear.loadEpic("issue");
  expect(snapshot.labels).toBeUndefined();
  expect(snapshot.subIssues[0]?.labels).toBeUndefined();
});
