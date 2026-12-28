import { describe, expect, test } from "bun:test";
import { createLinearTracker, type LinearClient } from "../packages/plugin-linear/src/linear";

describe("linear tracker", () => {
  test("reads the blockers of several issues in one request", async () => {
    const calls: { query: string; variables: unknown }[] = [];
    const relation = (blocker: string, blocked: string) => ({
      type: "blocks",
      issue: { id: blocker },
      relatedIssue: { id: blocked },
    });
    const client: LinearClient = {
      async query(query, variables) {
        calls.push({ query, variables });
        if (query.includes("IssueBlockers"))
          return {
            issues: {
              nodes: [
                {
                  id: "acme-a",
                  inverseRelations: {
                    nodes: [
                      relation("acme-b", "acme-a"),
                      { ...relation("acme-c", "acme-a"), type: "related" },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
                {
                  id: "acme-d",
                  inverseRelations: {
                    nodes: [relation("acme-b", "acme-d")],
                    pageInfo: { hasNextPage: true, endCursor: "next" },
                  },
                },
              ],
            },
          };
        return {
          issue: {
            id: "acme-d",
            relations: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            inverseRelations: {
              nodes: [relation("acme-b", "acme-d"), relation("acme-e", "acme-d")],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      },
    };
    const blockers = await createLinearTracker(client).listBlockers(["acme-a", "acme-d"]);
    expect([...blockers]).toEqual([
      ["acme-a", ["acme-b"]],
      ["acme-d", ["acme-b", "acme-e"]],
    ]);
    expect(calls[0]?.variables).toEqual({ ids: ["acme-a", "acme-d"] });
    expect(calls.map((call) => call.query.includes("IssueBlockers"))).toEqual([true, false]);
  });

  test("loads sub-issues in sort order and maps blocks relations", async () => {
    const calls: string[] = [];
    const client: LinearClient = {
      async query(query, variables) {
        calls.push(query);
        if (query.includes("IssueSnapshot")) {
          return {
            issue: {
              id: "parent",
              identifier: "ENG-1",
              title: "Export",
              description: null,
              children: {
                nodes: [
                  {
                    id: "b",
                    identifier: "ENG-3",
                    title: "b",
                    subIssueSortOrder: 2,
                    state: { type: "completed" },
                  },
                  { id: "a", identifier: "ENG-2", title: "a", subIssueSortOrder: 1 },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          };
        }
        if (query.includes("IssueStates")) {
          return {
            issue: {
              team: {
                states: {
                  nodes: [
                    { id: "st_review", name: "In Review", type: "started" },
                    { id: "st_progress", name: "In Progress", type: "started" },
                  ],
                },
              },
            },
          };
        }
        if (query.includes("issueUpdate")) {
          expect(variables?.["input"]).toEqual({ stateId: "st_progress" });
          return { issueUpdate: { success: true } };
        }
        if (query.includes("agentActivityCreate")) {
          return { agentActivityCreate: { success: true, agentActivity: { id: "activity" } } };
        }
        return {
          issue: {
            id: "a",
            relations: {
              nodes: [
                { type: "related", issue: { id: "a" }, relatedIssue: { id: "z" } },
                { type: "blocks", issue: { id: "a" }, relatedIssue: { id: "b" } },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
            inverseRelations: {
              nodes: [{ type: "blocks", issue: { id: "a" }, relatedIssue: { id: "b" } }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        };
      },
    };
    const tracker = createLinearTracker(client);
    const epic = await tracker.loadEpic("parent");
    expect(epic.subIssues.map((issue) => issue.identifier)).toEqual(["ENG-2", "ENG-3"]);
    expect(epic.subIssues.map((issue) => issue.stateType)).toEqual([null, "completed"]);
    expect(await tracker.listDeps("a")).toEqual([
      { blockerLinearIssueId: "a", blockedLinearIssueId: "b" },
    ]);
    await tracker.setStatus({ linearIssueId: "a", stateType: "started" });
    await tracker.postProgress({ sessionId: "ses_1", kind: "thought", body: "hello" });
    expect(calls.some((query) => query.includes("agentActivityCreate"))).toBe(true);
  });

  test("askQuestion sends a select signal and keeps the body as free text", async () => {
    const inputs: unknown[] = [];
    const client: LinearClient = {
      async query(_query, variables) {
        inputs.push(variables?.["input"]);
        return { agentActivityCreate: { success: true, agentActivity: { id: "activity" } } };
      },
    };
    const tracker = createLinearTracker(client);
    await tracker.askQuestion({
      sessionId: "ses_1",
      body: "Include archived rows?\n\nReply with one of the options, or answer in your own words.",
      options: ["yes", "no"],
    });
    expect(inputs[0]).toEqual({
      agentSessionId: "ses_1",
      content: {
        type: "elicitation",
        body: "Include archived rows?\n\nReply with one of the options, or answer in your own words.",
      },
      signal: "select",
      signalMetadata: {
        options: [
          { label: "yes", value: "yes" },
          { label: "no", value: "no" },
        ],
      },
    });
  });
});
