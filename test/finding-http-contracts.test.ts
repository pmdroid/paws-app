import { expect, test } from "bun:test";
import type { z } from "zod";
import {
  dashboardContracts as routes,
  type FindingsResponse,
  type FindingGroupsResponse,
  type FindingView,
} from "../src/dashboard";
import { send } from "../src/http-contract";

type Matches<T, R extends T> = R;
export type FindingResponses = [
  Matches<FindingsResponse, z.infer<(typeof routes.findings.responses)[200]>>,
  Matches<{ finding: FindingView }, z.infer<(typeof routes.changeFinding.responses)[200]>>,
  Matches<FindingGroupsResponse, z.infer<(typeof routes.groups.responses)[200]>>,
  Matches<
    { ok: true; identifier: string | null },
    z.infer<(typeof routes.changeGroup.responses)[200]>
  >,
  Matches<{ queued: true }, z.infer<(typeof routes.changeGroup.responses)[202]>>,
];

const at = "2026-01-01T00:00:00Z";
const finding = {
  id: 1,
  repository: "owner/repo",
  path: "src/app.ts",
  lines: "12",
  severity: "P1",
  review: "review",
  text: "Check input",
  bugClass: "validation",
  why: "pre-existing",
  firstSeenAt: at,
  lastSeenAt: at,
  itemCount: 1,
  items: [{ id: "1", title: "Review" }],
  status: "dismissed",
  statusBy: "Ada",
  statusAt: at,
  statusReason: "Duplicate",
  filedIssue: null,
};
const findings = [finding];
const group = {
  id: "g",
  workspaceId: "w",
  repository: "owner/repo",
  teamId: "team",
  title: "Review",
  summary: "One finding",
  scope: "src",
  suggestedIssue: "1",
  memberIds: [1],
  createdAt: 1,
  runId: "run",
  status: "open",
  statusReason: null,
  filedIssue: null,
  action: "file",
  findings,
};
const lastRun = {
  id: "run",
  startedAt: 1,
  finishedAt: 2,
  status: "completed",
  tokens: 20,
  groupCount: 1,
  error: null,
  skipReason: "No change",
};
const counts = { P0: 0, P1: 1, P2: 0, P3: 0 };
for (const [contract, status, body] of [
  [
    routes.findings,
    200,
    { findings, total: 1, counts, repositories: ["owner/repo"], reviews: ["review"] },
  ],
  [routes.changeFinding, 200, { finding }],
  [routes.groups, 200, { groups: [group], lastRun, canRun: true, canChange: true, enabled: true }],
  [routes.changeGroup, 200, { ok: true, identifier: "1" }],
  [routes.changeGroup, 202, { queued: true }],
] as const) {
  test(`${contract.method} ${contract.path} preserves the full ${status} response`, async () => {
    expect(await send(contract, status, body).json()).toEqual(body);
  });
}

test("finding validation reports the first invalid field in the original order", () => {
  const schema = routes.changeFinding.request;
  const dismiss = { id: 1, action: "dismiss" } as const;
  for (const [input, message] of [
    [null, "Send a finding and an action."],
    [{}, "Send the finding's id."],
    [{ id: 1 }, "The action is dismiss or reopen."],
    [{ ...dismiss, reason: "  " }, "Say why the finding is dismissed."],
    [{ ...dismiss, reason: "a".repeat(501) }, "Keep the reason under 500 characters."],
  ] as const)
    expect(schema.safeParse(input).error?.issues[0]?.message).toBe(message);
  expect(schema.parse({ ...dismiss, reason: " done " })).toEqual({ ...dismiss, reason: "done" });
});
