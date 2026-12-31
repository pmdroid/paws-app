import { expect, test } from "bun:test";
import { listBacklog } from "./backlog";
import { waitText } from "./issue-flow";
import { parseProposals } from "./new-work";

const flow = {
  ...{ run: "run-1", title: "Ask <first>", file: "ask-first.yaml", why: "label" },
  waits: [{ step: "go", reason: null }],
};
const proposal = { itemId: "item-1", key: "A-1", version: 1, title: "Sort it" };
const backlog = (saved: unknown) =>
  listBacklog({ saved: parseProposals([saved]), repositoryName: String } as never);

test("a backlog item that waits for its flow links to the run in place of Start", () => {
  const waiting = backlog({ ...proposal, flow });
  expect(waiting).toContain('<a href="/workflows/runs/run-1">Waits for go</a>');
  expect(waiting).not.toContain('data-action="backlog-start"');
  expect(backlog(proposal)).toContain('data-action="backlog-start"');
});

test("a step that can't go on says why", () => {
  expect(waitText({ waits: [] })).toBe("Waits for its flow");
  const failed = [{ step: "implement", reason: "Only members can start work." }];
  expect(waitText({ waits: failed })).toBe("Waits for implement: Only members can start work.");
});
