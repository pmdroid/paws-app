import { expect, test } from "bun:test";
import {
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowCheck,
  fakeWorkflowReads,
} from "./fake";
import type { FakeCheckContext, FakeWorkflows } from "./fake";
import { waitForMergeReadiness } from "./readiness";

const head = "a".repeat(40);
const path = ".github/workflows/ci.yml";
const name = "lint, format, types, test, dashboard build";
const ciYml = {
  files: { [path]: "on:\n  push:\n    branches: [main, 'paws-ci/**']\n  pull_request:\n" },
};
const push = fakeWorkflowCheck(name, "push", "SUCCESS");
function read(checks: FakeCheckContext[], workflows: FakeWorkflows, createdAt = new Date()) {
  return waitForMergeReadiness({
    ...{ owner: "acme", repo: "app", prNumber: 7, head, releaseWhilePending: true },
    token: async () => "synthetic-token",
    publishedAt: () => Date.now() - 4 * 60 * 60_000,
    client: {
      async request(request) {
        if (request.path === "/graphql") {
          const body = fakeMergeReadiness(head);
          body.data.repository.object.statusCheckRollup.contexts.nodes = checks;
          body.data.repository.pullRequest.createdAt = createdAt.toISOString();
          return { status: 200, body };
        }
        return (fakeRequiredChecks(request, { rulesets: [name] }) ??
          fakeWorkflowReads(request, workflows))!;
      },
    },
  });
}

test("pull request triggers apply branch filters on the base", async () => {
  for (const [filters, outcome] of [
    ["", "pending"],
    ["{branches: [develop]}", "ready"],
    ["{branches-ignore: [main]}", "ready"],
    ["{branches: ['**', '!main']}", "ready"],
    ["{branches: ['**', '!main', main]}", "pending"],
  ] as const) {
    const files = { [path]: `on:\n  push:\n  pull_request_target: ${filters}\n` };
    expect((await read([push], { files })).outcome).toBe(outcome);
  }
  expect((await read([push], ciYml, new Date(Date.now() - 11 * 60_000))).pullRunMissing).toBe(true);
});
