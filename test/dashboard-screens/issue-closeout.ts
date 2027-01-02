import type { Where } from "../../src/dashboard/src/work-place";
import { shown } from "../../src/dashboard/test/place";
import type {
  StatusAgentCheck,
  StatusCheck,
  StatusItemEvent,
} from "../../src/dashboard/src/contract";
import {
  fullStatusFixture,
  issueResource,
  type FullStatus,
  type FixtureItem,
} from "../../src/dashboard/test/fixtures";
import { waitForIssueView, statusApi, type Screen } from "./screen";

const ID = "ENG-101";
const PATH = `/issues/${ID}`;
const WIDTHS = [1440, 390];
const MERGED_AT = "2026-10-09T22:12:00.000Z";
const MERGE_URL = "https://github.com/acme/platform/commit/c7190ef4d2";

type Scenario =
  | "verify"
  | "closeout"
  | "ready"
  | "queue"
  | "conflict"
  | "merged"
  | "paused"
  | "stopped";

function event(at: string, from: Where, to: Where, name: string): StatusItemEvent {
  return { at, kind: "transition", from, to, event: name, reason: null, actor: null };
}

const IMPLEMENTED: StatusItemEvent[] = [
  event("2026-10-09T21:33:00.000Z", "slot", "agent", "dispatched"),
  event("2026-10-09T21:52:00.000Z", "agent", "closeout", "turn_ended"),
];
const ACCEPTED = event("2026-10-09T22:04:00.000Z", "closeout", "delivery", "closeout_accepted");

function agentChecks(last: StatusAgentCheck["state"], detail: string | null): StatusAgentCheck[] {
  return [
    {
      id: "install",
      command: "bun install",
      stdout: "108 packages installed",
      state: "passed",
      startedAt: "2026-10-09T21:34:02.000Z",
      finishedAt: "2026-10-09T21:34:20.000Z",
      attempt: 1,
      detail: null,
    },
    {
      id: "lint",
      command: "bun run lint",
      stdout: "No warnings",
      stderr: "Lint complete",
      state: "passed",
      startedAt: "2026-10-09T21:34:20.000Z",
      finishedAt: "2026-10-09T21:34:26.000Z",
      attempt: 1,
      detail: null,
    },
    {
      id: "test",
      command: "bun test",
      state: last,
      startedAt: "2026-10-09T21:38:00.000Z",
      finishedAt: last === "running" ? null : "2026-10-09T21:38:12.000Z",
      attempt: 1,
      detail,
    },
  ];
}

function mutate(full: FullStatus, scenario: Scenario): FixtureItem {
  const item = full.items.find((entry) => entry.id === ID)!;
  const run = full.runs.find((entry) => entry.itemId === ID)!;
  const verdict = full.verdicts.find((entry) => entry.itemId === ID)!;
  item.pr = { ...item.pr!, title: item.title, head: verdict.headSha ?? undefined };
  full.mergeHistory = (full.mergeHistory ?? []).filter((entry) => entry.itemId !== ID);
  const queue = () => full.mergeQueue.filter((entry) => entry.itemId === ID);
  const others = () => full.mergeQueue.filter((entry) => entry.itemId !== ID);
  switch (scenario) {
    case "verify":
    case "closeout": {
      Object.assign(item, shown("closeout"));
      item.timeline = IMPLEMENTED;
      run.state = "verifying";
      full.mergeQueue = others();
      const [typecheck, unit, review] = verdict.checks as [StatusCheck, StatusCheck, StatusCheck];
      const running: StatusCheck = {
        ...unit,
        id: "test",
        command: "bun test",
        state: "running",
        elapsedMs: 80_000,
        exitCode: undefined,
        stdout: undefined,
        liveTail:
          "bun test v1.4.2\n\n✓ export worker > writes a manifest [12ms]\n✓ export worker > archives a report [31ms]",
      };
      const waiting: StatusCheck = { ...review, state: "pending", detail: null };
      Object.assign(verdict, {
        decision: "running",
        sealed: false,
        summary: "",
        checks:
          scenario === "verify"
            ? [
                typecheck,
                {
                  id: "export",
                  kind: "verify",
                  command: "Export validator",
                  state: "failed",
                  detail: "Export validation found a problem.",
                  elapsedMs: 12000,
                  findings:
                    "P1 · Manifest missing from the archive.\nEvidence export-replay · 718ab8af",
                },
                waiting,
              ]
            : [
                typecheck,
                running,
                waiting,
                {
                  id: "install",
                  kind: "setup",
                  command: "bun install",
                  state: "passed",
                  elapsedMs: 18_000,
                  detail: null,
                  reusedFromAgentAt: "2026-10-09T21:34:20.000Z",
                },
              ],
        attempts: undefined,
      });
      break;
    }
    case "ready":
      Object.assign(item, shown("delivery"));
      item.timeline = [...IMPLEMENTED, ACCEPTED];
      full.mergeQueue = others();
      break;
    case "queue":
      Object.assign(item, shown("delivery"));
      item.mergePhase = "queued";
      item.timeline = [...IMPLEMENTED, ACCEPTED];
      item.mergeQueue = { repository: "acme/platform", position: 2, total: 2, ahead: "ENG-98" };
      full.mergeQueue = [
        ...others(),
        ...queue().map((entry) => ({
          ...entry,
          position: 2,
          waitingFor: "ahead" as const,
          detail: null,
          steps: [],
        })),
      ];
      break;
    case "conflict":
      Object.assign(item, shown("agent"));
      item.timeline = [
        ...IMPLEMENTED,
        ACCEPTED,
        {
          ...event("2026-10-09T22:10:00.000Z", "delivery", "slot", "restart"),
          kind: "restart",
          reason: "conflict",
        },
        event("2026-10-09T22:11:00.000Z", "slot", "agent", "dispatched"),
      ];
      item.held = { reason: "overlap", blockers: ["ENG-98"], files: ["src/export/worker.ts"] };
      run.state = "running";
      full.mergeQueue = others();
      break;
    case "merged":
      Object.assign(item, shown("merged"));
      item.noControls = true;
      item.timeline = [...IMPLEMENTED, ACCEPTED, event(MERGED_AT, "delivery", "merged", "merged")];
      item.pr = {
        ...item.pr,
        state: "merged",
        mergeSha: "c7190ef4d2",
        mergeUrl: MERGE_URL,
        mergedAt: MERGED_AT,
      };
      full.mergeQueue = others();
      full.mergeHistory.push({
        itemId: ID,
        repository: "acme/platform",
        outcome: "merged",
        reason: null,
        at: MERGED_AT,
        settings: { order: "queue", mainMoved: "ci", rule: null },
      });
      break;
    case "paused":
    case "stopped":
      Object.assign(item, shown(scenario === "paused" ? "resume" : "cancelled"));
      item.timeline =
        scenario === "paused"
          ? IMPLEMENTED.slice(0, 1)
          : [
              ...IMPLEMENTED.slice(0, 1),
              event("2026-10-09T21:38:12.000Z", "agent", "cancelled", "stopped"),
            ];
      if (scenario === "paused")
        item.doing = { kind: "paused", runners: [], since: "2026-10-09T21:38:10.000Z" };
      else item.noControls = true;
      run.state = scenario === "paused" ? "paused" : "stopped";
      full.mergeQueue = others();
      full.verdicts = full.verdicts.filter((entry) => entry.itemId !== ID);
      break;
  }
  return item;
}

function api(scenario: Scenario): Record<string, unknown> {
  const full = fullStatusFixture();
  mutate(full, scenario);
  const checks =
    scenario === "paused"
      ? agentChecks("running", null)
      : scenario === "stopped"
        ? agentChecks("failed", "Cancelled")
        : agentChecks("passed", null);
  const detail = issueResource(full, ID);
  if (scenario === "conflict") {
    detail.statusParts.rounds = [{ cause: "conflict", round: 1, most: 3, outcome: null }];
  }
  return {
    ...statusApi(full),
    [`/api/issues/${ID}`]: { ...detail, agentChecks: checks },
  };
}

const READY: Record<Scenario, { initial: string; target: string }> = {
  verify: {
    initial: ".issue-layout .issue-title",
    target: '[aria-label="Findings and evidence"]',
  },
  closeout: { initial: ".issue-layout .issue-title", target: "#issue-agent-checks" },
  ready: { initial: ".work-progress", target: ".work-progress" },
  queue: { initial: ".work-progress, #issue-outcome", target: ".work-progress, #issue-outcome" },
  conflict: { initial: ".work-progress", target: ".issue-outcome-row" },
  merged: { initial: "#issue-outcome", target: "#issue-outcome" },
  paused: { initial: ".issue-layout", target: "#issue-agent-checks" },
  stopped: { initial: ".issue-layout", target: "#issue-agent-checks" },
};

const SCENARIOS: readonly Scenario[] = [
  "verify",
  "closeout",
  "ready",
  "queue",
  "conflict",
  "merged",
  "paused",
  "stopped",
];

export default SCENARIOS.map((scenario): Screen => ({
  name: `issue-closeout-${scenario}-detailed`,
  path:
    PATH +
    (READY[scenario].target === "#issue-agent-checks" || scenario === "verify"
      ? "#checks"
      : "#issue"),
  api: api(scenario),
  widths: WIDTHS,
  ready: READY[scenario].initial,
  act: async (page) => {
    await waitForIssueView(page);
    // Why: The base dashboard has no conflict list and collapses findings.
    const legacy = await page.locator("#issue-view-toggle").count();
    const target = page
      .locator(legacy && scenario === "conflict" ? ".work-progress" : READY[scenario].target)
      .first();
    const setup = page.locator("details.issue-setup:not([open]) > summary");
    if (await setup.isVisible()) await setup.click();
    if (legacy && scenario === "verify") {
      const toggle = page.locator('#issue-closeout-toggle[aria-expanded="false"]');
      if (await toggle.isVisible()) await toggle.click();
    }
    await target.waitFor();
    if (scenario === "verify") await target.scrollIntoViewIfNeeded();
  },
})) satisfies Screen[];
