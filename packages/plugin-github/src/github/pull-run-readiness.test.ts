import { expect, test } from "bun:test";
import {
  fakeMergeReadiness,
  fakeRequiredChecks,
  fakeWorkflowCheck,
  fakeWorkflowReads,
} from "./fake";
import type { FakeCheckContext, FakeWorkflows } from "./fake";
import { waitForReadiness } from "../../../../test/merge/wait-for-readiness";
import { readMergeReadiness } from "./readiness";

const head = "a".repeat(40);
const path = ".github/workflows/ci.yml";
const name = "lint, format, types, test, dashboard build";
const ciYml = {
  files: { [path]: "on:\n  push:\n    branches: [main, 'paws-ci/**']\n  pull_request:\n" },
};
const push = fakeWorkflowCheck(name, "push", "SUCCESS");
function read(checks: FakeCheckContext[], workflows: FakeWorkflows, createdAt = new Date()) {
  return waitForReadiness(readMergeReadiness, {
    ...{ owner: "acme", repo: "app", prNumber: 7, head, once: true },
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

test("CI configuration is cached per base and failed reads are retried", async () => {
  const response = fakeMergeReadiness(head);
  response.data.repository.object.statusCheckRollup.contexts.nodes = [push];
  const calls: string[] = [];
  let fail = "/rules/branches/";
  const input: Parameters<typeof readMergeReadiness>[0] = {
    owner: "acme",
    repo: "app",
    prNumber: 7,
    head,
    token: async () => "synthetic-token",
    client: {
      async request(request) {
        if (request.path === "/graphql") return { status: 200, body: response };
        calls.push(request.path);
        if (fail && request.path.includes(fail)) return { status: 503, body: {} };
        return (fakeRequiredChecks(request, { rulesets: [name] }) ??
          fakeWorkflowReads(request, ciYml))!;
      },
    },
  };
  const count = (part: string) => calls.filter((call) => call.includes(part)).length;
  for (const next of ["/contents/", ""]) {
    expect((await readMergeReadiness(input)).outcome).toBe("blocked");
    fail = next;
  }
  for (let i = 0; i < 2; i++) expect((await readMergeReadiness(input)).outcome).toBe("pending");
  expect([count("/rules/branches/"), count("/contents/")]).toEqual([2, 2]);
  response.data.repository.pullRequest.baseRef.target.oid = "b".repeat(40);
  await readMergeReadiness(input);
  expect([count("/rules/branches/"), count("/contents/")]).toEqual([3, 3]);
});
