import type { Page } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusIssueVm,
  StatusIssueVmAttempt,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, issueResource } from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

// The issue VM view in each setup phase of the mockup, on fixture issue ENG-104. Times follow the
// mockup's: queued at 21:34 UTC, each finished step taking the mockup's seconds and the current
// one 60% of them.
const ID = "ENG-104";
const QUEUED = Date.parse("2026-10-09T21:34:00.000Z");
const iso = (seconds: number) => new Date(QUEUED + seconds * 1000).toISOString();

// Seconds after the queue time at which each of the eight setup steps starts.
const STEP_SECONDS = [42, 3, 38, 31, 12, 8, 6, 2];
const starts = STEP_SECONDS.map((_, i) =>
  STEP_SECONDS.slice(0, i).reduce((sum, seconds) => sum + seconds, 0),
);
const currentFor = (i: number) => Math.ceil(STEP_SECONDS[i]! * 0.6);

const PHASES = [
  "waiting",
  "requested",
  "creating",
  "packages",
  "installing",
  "connecting",
  "online",
  "ready",
] as const;

function attempt(index: number, change: Partial<StatusIssueVmAttempt> = {}): StatusIssueVmAttempt {
  const reached = (step: number) => (index >= step ? iso(starts[step]!) : null);
  return {
    attempt: 1,
    provider: "hetzner",
    state: index >= 6 ? "awake" : "creating",
    runner: index >= 6 ? "issue-vm-eng-104" : null,
    host: null,
    name: index >= 3 ? "paws-eng-104" : null,
    requestedAt: iso(starts[1]!),
    createdAt: reached(2),
    packagesAt: reached(3),
    runnerInstallAt: reached(4),
    runnerOnlineAt: reached(5),
    reusedAt: null,
    endedAt: null,
    failure: null,
    ...change,
  };
}

function detail(
  generatedAt: string,
  issueVm: StatusIssueVm,
  attempts: StatusIssueVmAttempt[],
): Record<string, unknown> {
  const full = fullStatusFixture();
  full.generatedAt = generatedAt;
  const item = full.items.find((entry) => entry.id === ID)!;
  item.blockers = [];
  item.timeline = [
    {
      at: iso(0),
      kind: "transition",
      from: "planning",
      to: "queued",
      event: "delegated",
      reason: null,
      actor: null,
    },
  ];
  const resource: IssueDetailResponse = {
    ...issueResource(full, ID),
    issueVm,
    ...(attempts.length ? { issueVmAttempts: attempts } : {}),
  };
  return { ...statusApi(full), [`/api/issues/${ID}`]: resource };
}

function phase(index: number) {
  const seconds = starts[index]! + currentFor(index);
  const now = iso(seconds);
  const issueVm: StatusIssueVm =
    index === 0
      ? {
          provider: "unknown",
          state: "unknown",
          phase: "waiting",
          since: iso(0),
          detail: "Waiting for an issue VM: the workspace already has 4 of 4",
        }
      : {
          provider: "hetzner",
          state: index >= 6 ? "awake" : "creating",
          phase: PHASES[index],
          since: iso(starts[index]!),
          detail: null,
        };
  return { now, api: detail(now, issueVm, index === 0 ? [] : [attempt(index)]) };
}

function failed() {
  // The runner was enrolled at the Connect runner step and never connected within 2 minutes.
  const ended = starts[5]! + 120;
  const now = iso(ended + 30);
  const issueVm: StatusIssueVm = {
    provider: "hetzner",
    state: "failed",
    phase: "failed",
    since: iso(ended),
    detail: null,
  };
  const vm = attempt(5, {
    state: "failed",
    endedAt: iso(ended),
    failure: "The runner did not connect within 2 minutes",
  });
  return { now, api: detail(now, issueVm, [vm]) };
}

const detailed = async (page: Page) => await showIssueView(page, "detailed");
const READY = "[data-issue-vm-page]";

const scenarios: [string, { now: string; api: Record<string, unknown> }][] = [
  ...PHASES.map((name, index) => [`vm${name}`, phase(index)] as [string, ReturnType<typeof phase>]),
  ["vmfailed", failed()],
];
const SIMPLE = new Set(["vmwaiting", "vmfailed"]);

export default scenarios.flatMap(([scenario, { now, api }]) => [
  ...(SIMPLE.has(scenario)
    ? [
        {
          name: `issue-vm-${scenario}-simple`,
          path: `/issues/${ID}`,
          api,
          now,
          widths: [1440, 390],
          ready: READY,
        },
      ]
    : []),
  {
    name: `issue-vm-${scenario}-detailed`,
    path: `/issues/${ID}`,
    api,
    now,
    widths: [1440, 390],
    ready: READY,
    act: detailed,
  },
]) satisfies Screen[];
