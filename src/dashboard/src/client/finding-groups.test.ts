import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { groupingRun, renderFindingGroups } from "./finding-groups";
import { renderFindings } from "./findings";
import { themedMarkup } from "./theme";
import type { FindingGroupsResponse } from "../finding-groups";
import { DEFAULT_FINDING_FILTER } from "../findings";

const data: FindingGroupsResponse = {
  canRun: true,
  canChange: true,
  enabled: true,
  lastRun: {
    id: "run",
    startedAt: Date.parse("2026-10-28T06:00Z"),
    finishedAt: Date.parse("2026-10-28T06:00:12Z"),
    status: "completed",
    tokens: 1500,
    groupCount: 1,
    error: null,
  },
  groups: [
    {
      id: "group",
      workspaceId: "ws",
      repository: "acme/app",
      teamId: "team",
      title: "Use constant-time comparisons",
      summary: "Compare secrets without leaking timing",
      scope: "src/auth and src/linear",
      suggestedIssue: "PAWS-20",
      memberIds: [1],
      createdAt: 1,
      runId: "run",
      status: "open",
      statusReason: null,
      filedIssue: null,
      action: null,
      findings: [
        {
          id: 1,
          repository: "acme/app",
          path: "src/auth.ts",
          lines: "12-14",
          severity: "P1",
          review: "security",
          text: '<img src=x onerror="alert(1)">',
          bugClass: "timing",
          why: "pre-existing",
          firstSeenAt: "2026-10-28T06:00Z",
          lastSeenAt: "2026-10-28T06:00Z",
          itemCount: 2,
          items: [],
          status: "open",
          statusBy: null,
          statusAt: null,
          statusReason: null,
          filedIssue: null,
        },
      ],
    },
  ],
};

const opened = { local: true, busy: false, open: "group-group" };

test("Groups renders the shared fix, scope, severity, members, explicit actions and run cost", () => {
  const closed = renderFindingGroups(data, { local: true, busy: false });
  for (const value of [
    'data-severity="P1"',
    "Use constant-time comparisons",
    "Compare secrets without leaking timing",
    "acme/app",
  ])
    expect(closed).toContain(value);
  expect(closed).toContain('data-finding-preview="group-group"');
  const html = renderFindingGroups(data, opened);
  for (const value of [
    "src/auth and src/linear",
    "src/auth.ts:12-14",
    "Save as follow-up",
    "Add to PAWS-20",
    "Dismiss group",
  ])
    expect(html).toContain(value);
  expect(groupingRun(data)).toBe(
    "Last run 2026-10-28 06:00 UTC found 1 group, took 12.0 s and used 1,500 tokens.",
  );
  expect(html).toContain("?status=all#finding-1");
  expect(html).toContain("&lt;img");
  const themed = renderToStaticMarkup(themedMarkup(html));
  expect(themed).not.toContain("<img");
  expect(themed).toContain("&lt;img");
});

test("run now is admin-only, remote views are read-only and actions disable while busy", () => {
  const page = (canRun: boolean, local: boolean) =>
    renderFindings({
      data: null,
      groups: { ...data, canRun },
      mode: "groups",
      filter: DEFAULT_FINDING_FILTER,
      busy: false,
      error: null,
      message: "",
      local,
    });
  expect(page(true, true)).toContain("Run now");
  expect(page(false, true)).not.toContain("Run now");
  expect(page(true, false)).not.toContain("Run now");
  const remote = renderFindingGroups(data, { ...opened, local: false });
  expect(remote).toContain("src/auth and src/linear");
  expect(remote).not.toContain("data-group-action");
  expect(remote).not.toContain("data-group-dismiss");
  const member = renderFindingGroups({ ...data, canChange: false }, opened);
  expect(member).toContain("src/auth.ts:12-14");
  expect(member).not.toContain("data-group-action");
  expect(member).not.toContain("data-group-dismiss");
  expect(renderFindingGroups(data, { ...opened, busy: true })).toContain(
    'data-group-action="file" data-group-id="group" disabled',
  );
  expect(renderFindingGroups({ ...data, groups: [] }, { local: true, busy: false })).toContain(
    "No groups yet",
  );
});

test("groups with no Paws suggestion offer only a new follow-up or dismissal", () => {
  const group = { ...data.groups[0]!, suggestedIssue: null };
  const html = renderFindingGroups({ ...data, groups: [group] }, opened);
  expect(html).toContain("Save as follow-up");
  expect(html).not.toContain('data-group-action="add"');
  expect(html).toContain("Dismiss group");
});

test("a group that is no longer open says what became of it", () => {
  const closed = (patch: object) =>
    renderFindingGroups({ ...data, groups: [{ ...data.groups[0]!, ...patch }] }, opened);
  const previouslyFiled = closed({ status: "filed", filedIssue: "PAS-31" });
  expect(previouslyFiled).toContain("Filed as PAS-31");
  expect(previouslyFiled).not.toContain("data-group-action");
  expect(closed({ status: "added", filedIssue: "PAS-20" })).toContain("Added to PAS-20");
  const dismissed = closed({ status: "dismissed", statusReason: "Tracked elsewhere." });
  expect(dismissed).toContain('<span class="findings-outcome">Dismissed</span>');
  expect(dismissed).toContain("Tracked elsewhere.");
  expect(dismissed).not.toContain("data-group-action");
});

test("the run status explains a skipped, failed, unfinished or missing run", () => {
  const run = data.lastRun!;
  const said = (patch: object) => groupingRun({ ...data, lastRun: { ...run, ...patch } });
  expect(said({ skipReason: "No findings changed since the last completed grouping." })).toBe(
    "Last run 2026-10-28 06:00 UTC. Skipped: No findings changed since the last completed grouping.",
  );
  expect(said({ status: "failed" })).toContain("failed. Check the workspace helper key");
  expect(said({ status: "running", finishedAt: null })).toBe(
    "Grouping has been running since 2026-10-28 06:00 UTC.",
  );
  expect(said({ tokens: null })).toBe("Last run 2026-10-28 06:00 UTC found 1 group, took 12.0 s.");
  expect(groupingRun({ ...data, lastRun: null })).toBe(
    "No grouping run yet. Daily grouping requires a workspace helper key.",
  );
});

test("a workspace with grouping off says so instead of the last run", () => {
  expect(groupingRun({ ...data, enabled: false })).toBe(
    "Daily grouping is off. Turn it on under Change.",
  );
  expect(groupingRun({ ...data, enabled: false, canChange: false })).toBe(
    "Daily grouping is off. A workspace admin can turn it on.",
  );
});
