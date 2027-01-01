import type { Page } from "@playwright/test";
import type {
  StatusAgentCheck,
  StatusCheck,
  StatusItem,
  StatusItemEvent,
} from "../../src/dashboard/src/contract";
import {
  fullStatusFixture,
  issueResource,
  type FullStatus,
} from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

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

function event(at: string, from: string, to: string, name: string): StatusItemEvent {
  return { at, kind: "transition", from, to, event: name, reason: null, actor: null };
}

const IMPLEMENTED: StatusItemEvent[] = [
  event("2026-10-09T21:33:00.000Z", "queued", "running", "dispatched"),
  event("2026-10-09T21:52:00.000Z", "running", "verifying", "turn_ended"),
];
const ACCEPTED = event("2026-10-09T22:04:00.000Z", "verifying", "merge_queue", "closeout_accepted");

function agentChecks(last: StatusAgentCheck["state"], detail: string | null): StatusAgentCheck[] {
  return [
    {
      id: "install",
      state: "passed",
      startedAt: "2026-10-09T21:34:02.000Z",
      finishedAt: "2026-10-09T21:34:20.000Z",
      attempt: 1,
      detail: null,
    },
    {
      id: "lint",
      state: "passed",
      startedAt: "2026-10-09T21:34:20.000Z",
      finishedAt: "2026-10-09T21:34:26.000Z",
      attempt: 1,
      detail: null,
    },
    {
      id: "test",
      state: last,
      startedAt: "2026-10-09T21:38:00.000Z",
      finishedAt: last === "running" ? null : "2026-10-09T21:38:12.000Z",
      attempt: 1,
      detail,
    },
  ];
}

function mutate(full: FullStatus, scenario: Scenario): StatusItem {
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
      item.state = "verifying";
      item.timeline = IMPLEMENTED;
      run.state = "verifying";
      full.mergeQueue = others();
      const [typecheck, unit, review] = verdict.checks as [StatusCheck, StatusCheck, StatusCheck];
      const running: StatusCheck = {
        ...unit,
        state: "running",
        elapsedMs: 80_000,
        exitCode: undefined,
        stdout: undefined,
        liveTail:
          "bun test v1.4.2\n\n✓ export worker > writes a manifest [12ms]\n31 of 48 tests complete",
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
            : [typecheck, running, waiting],
        attempts: undefined,
      });
      break;
    }
    case "ready":
      item.state = "merge_queue";
      item.timeline = [...IMPLEMENTED, ACCEPTED];
      full.mergeQueue = others();
      break;
    case "queue":
      item.state = "merge_queue";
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
      item.state = "running";
      item.timeline = [
        ...IMPLEMENTED,
        ACCEPTED,
        {
          ...event("2026-10-09T22:10:00.000Z", "merge_queue", "queued", "restart"),
          kind: "restart",
          reason: "conflict",
        },
        event("2026-10-09T22:11:00.000Z", "queued", "running", "dispatched"),
      ];
      item.held = { reason: "overlap", blockers: ["ENG-98"], files: ["src/export/worker.ts"] };
      run.state = "running";
      full.mergeQueue = others();
      break;
    case "merged":
      item.state = "merged";
      item.noControls = true;
      item.timeline = [
        ...IMPLEMENTED,
        ACCEPTED,
        event(MERGED_AT, "merge_queue", "merged", "merged"),
      ];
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
      item.state = scenario === "paused" ? "running" : "stopped";
      item.timeline =
        scenario === "paused"
          ? IMPLEMENTED.slice(0, 1)
          : [
              ...IMPLEMENTED.slice(0, 1),
              event("2026-10-09T21:38:12.000Z", "running", "stopped", "stopped"),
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
  return {
    ...statusApi(full),
    [`/api/issues/${ID}`]: { ...issueResource(full, ID), agentChecks: checks },
  };
}

function view(mode: "simple" | "detailed") {
  return async (page: Page) => {
    await showIssueView(page, mode);
  };
}

const READY: Record<Scenario, { simple: string; detailed: string }> = {
  verify: {
    simple: ".issue-layout .issue-title",
    detailed: '[aria-label="Findings and evidence"]',
  },
  closeout: { simple: ".issue-layout .issue-title", detailed: "#issue-agent-checks" },
  ready: { simple: "#issue-outcome", detailed: "#issue-outcome" },
  queue: { simple: ".work-progress, #issue-outcome", detailed: ".work-progress, #issue-outcome" },
  conflict: { simple: "#issue-outcome", detailed: "#issue-outcome" },
  merged: { simple: "#issue-outcome", detailed: "#issue-outcome" },
  paused: { simple: ".issue-layout", detailed: "#issue-agent-checks" },
  stopped: { simple: ".issue-layout", detailed: "#issue-agent-checks" },
};

const SIMPLE: readonly Scenario[] = ["closeout", "merged"];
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

export default SCENARIOS.flatMap((scenario): Screen[] => [
  ...(SIMPLE.includes(scenario)
    ? [
        {
          name: `issue-closeout-${scenario}-simple`,
          path: PATH,
          api: api(scenario),
          widths: WIDTHS,
          ready: READY[scenario].simple,
          act: view("simple"),
        },
      ]
    : []),
  {
    name: `issue-closeout-${scenario}-detailed`,
    path: PATH,
    api: api(scenario),
    widths: WIDTHS,
    ready: READY[scenario].simple,
    act: async (page) => {
      await view("detailed")(page);
      if (READY[scenario].detailed === "#issue-agent-checks" || scenario === "verify")
        await page.locator("#issue-tab-checks").click();
      const target = page.locator(READY[scenario].detailed).first();
      const setup = page.locator("details.issue-setup:not([open]) > summary");
      if (await setup.isVisible()) await setup.click();
      if (scenario === "verify") {
        const checks = page.locator('#issue-closeout-toggle[aria-expanded="false"]');
        if (await checks.isVisible()) await checks.click();
      }
      await target.waitFor();
      if (scenario === "verify") await target.scrollIntoViewIfNeeded();
    },
  },
]) satisfies Screen[];
