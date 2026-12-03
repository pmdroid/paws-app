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
const pull = (conclusion: string) => fakeWorkflowCheck(name, "pull_request", conclusion);
const waiting = { outcome: "pending" as const, message: `Waiting for checks: ${name}.` };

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

test("a required check green on a paws-ci push waits for the pull_request run", async () => {
  const runs = [{ event: "pull_request", path }];
  expect(await read([push], { ...ciYml, runs })).toEqual(waiting);
});

test("the pull_request run's check decides: success is ready, failure is CI failed", async () => {
  expect((await read([push, pull("SUCCESS")], ciYml)).outcome).toBe("ready");
  expect(await read([push, pull("FAILURE")], ciYml)).toMatchObject({
    outcome: "ci_failed",
    failedChecks: [{ name, url: "https://ci.example/pull_request" }],
  });
});

test("no pull_request run ten minutes after the pull request opened is flagged", async () => {
  const opened = new Date(Date.now() - 11 * 60_000);
  const missing = await read([push], ciYml, opened);
  expect(missing).toMatchObject({ outcome: "pending", pullRunMissing: true });
  expect(missing.message).toStartWith("CI didn't report");
  const runs = [{ event: "pull_request", path }];
  expect(await read([push], { ...ciYml, runs }, opened)).toEqual(waiting);
  expect(await read([push], ciYml)).toEqual(waiting);
});

test("a workflow without a pull_request trigger is ready on the push run as today", async () => {
  for (const files of [{ [path]: "on:\n  push:\n" }, {}] as Record<string, string>[])
    expect((await read([push], { files })).outcome).toBe("ready");
});
