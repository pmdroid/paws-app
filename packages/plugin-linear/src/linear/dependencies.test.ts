import { expect, test } from "bun:test";
import { createFakeTracker } from "./fake";
import { createLinearIssueProvider } from "./issue-provider";
import { createLinearTracker } from "./tracker";

const page = (nodes: unknown[]) => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});
const blocks = (issue: Record<string, unknown>) => ({
  type: "blocks",
  issue,
  relatedIssue: { id: "blocked" },
});
const provider = (tracker: Parameters<typeof createLinearIssueProvider>[0]["tracker"]) =>
  createLinearIssueProvider({
    tracker,
    webhookSecret: async () => null,
    connection: async () => ({ connected: true }),
  });

test("each blocker's identifier is its key, and a blocker without one has no key", async () => {
  const queries: string[] = [];
  const tracker = createLinearTracker({
    query: async (query) => {
      queries.push(query);
      return {
        issue: {
          id: "blocked",
          relations: page([]),
          inverseRelations: page([
            blocks({ id: "open", identifier: "PAS-1", state: { type: "started" } }),
            blocks({ id: "done", identifier: "PAS-2", state: { type: "completed" } }),
            blocks({ id: "unnamed" }),
          ]),
        },
      };
    },
  });
  expect(await provider(tracker).dependencies!("blocked")).toEqual([
    { externalId: "open", key: "PAS-1" },
    { externalId: "done", key: "PAS-2", closed: true },
    { externalId: "unnamed" },
  ]);
  expect(queries).toHaveLength(1);
  expect(queries[0]!.match(/nodes \{ type issue \{ id identifier /g)).toHaveLength(2);
});

test("the fake tracker names a blocker that it knows", async () => {
  const blocker = { linearIssueId: "open", identifier: "PAS-1", title: "First" };
  const tracker = createFakeTracker([{ ...blocker, description: "", subIssues: [] }]);
  tracker.deps.set("blocked", [
    { blockerLinearIssueId: "open", blockedLinearIssueId: "blocked" },
    { blockerLinearIssueId: "unknown", blockedLinearIssueId: "blocked" },
  ]);
  expect(await provider(tracker).dependencies!("blocked")).toEqual([
    { externalId: "open", key: "PAS-1" },
    { externalId: "unknown" },
  ]);
});
