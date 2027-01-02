import type { Page } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusIssueVm,
  StatusIssueVmAttempt,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, issueResource } from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

const ID = "ENG-104";
const QUEUED = Date.parse("2026-10-09T21:34:00.000Z");
const iso = (seconds: number) => new Date(QUEUED + seconds * 1000).toISOString();

const STEP_SECONDS = [42, 3, 38, 31, 12, 8, 6, 2];
const starts = STEP_SECONDS.map((_, i) =>
  STEP_SECONDS.slice(0, i).reduce((sum, seconds) => sum + seconds, 0),
);
const currentFor = (i: number) => Math.ceil(STEP_SECONDS[i]! * 0.6);

const LINES = {
  waiting: "Waiting for an issue VM",
  requested: "Requesting its issue VM",
  creating: "Hetzner makes the server",
  packages: "Installing packages on its issue VM",
  installing: "Installing the runner on its issue VM",
  connecting: "The server at Hetzner installs what the agent needs",
  online: "Starting work on its issue VM",
  ready: "Starting work on its issue VM",
} as const;
const PHASES = Object.keys(LINES) as (keyof typeof LINES)[];

function attempt(index: number, change: Partial<StatusIssueVmAttempt> = {}): StatusIssueVmAttempt {
  const reached = (step: number) => (index >= step ? iso(starts[step]!) : null);
  return {
    attempt: 1,
    provider: "hetzner",
    providerLabel: "Hetzner Cloud",
    state: index >= 6 ? "awake" : "creating",
    runner: index >= 6 ? "issue-vm-eng-104" : null,
    host: null,
    name: index >= 3 ? "paws-eng-104" : null,
    requestedAt: iso(starts[1]!),
    createdAt: reached(2),
    packagesAt: reached(3),
    runnerInstallAt: reached(4),
    runnerOnlineAt: reached(5),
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
          line: LINES.waiting,
          detail: "Waiting for an issue VM: the workspace already has 4 of 4",
          wait: { code: "workspace_limit", inUse: 4, limit: 4 },
          waitText: "the workspace already has 4 of 4",
        }
      : {
          provider: "hetzner",
          providerLabel: "Hetzner Cloud",
          state: index >= 6 ? "awake" : "creating",
          phase: PHASES[index]!,
          line: LINES[PHASES[index]!],
          since: iso(starts[index]!),
          detail: null,
        };
  return { now, api: detail(now, issueVm, index === 0 ? [] : [attempt(index)]) };
}

/* Why: The repository's .agents/paws.yaml names the providers, so the page says where the choice came from. */
const LISTED_WAIT =
  ".agents/paws.yaml allows only Boat. Boat isn't installed. An admin can change this under Workspace › Virtual machines";

function listed(index: number) {
  const { now } = phase(index);
  const line = LINES[PHASES[index]!];
  const since = iso(starts[index]!);
  const issueVm: StatusIssueVm =
    index === 0
      ? {
          ...{ provider: "unknown", state: "unknown", phase: "waiting", since, line },
          detail: `Waiting for an issue VM: ${LISTED_WAIT}`,
          wait: { code: "listed_providers" },
          waitText: LISTED_WAIT,
        }
      : {
          ...{ provider: "boat", providerLabel: "Boat", state: "creating", since, line },
          ...{ phase: PHASES[index]!, detail: null },
        };
  const attempts =
    index === 0 ? [] : [attempt(index, { provider: "boat", providerLabel: "Boat", listed: true })];
  return { now, api: detail(now, issueVm, attempts) };
}

function failed() {
  // Invariant: The runner was enrolled at the Connect runner step and never connected within 2 minutes.
  const ended = starts[5]! + 120;
  const now = iso(ended + 30);
  const issueVm: StatusIssueVm = {
    provider: "hetzner",
    providerLabel: "Hetzner Cloud",
    state: "failed",
    phase: "failed",
    since: iso(ended),
    detail: null,
    line: "The server at Hetzner was not ready in time",
  };
  const vm = attempt(5, {
    state: "failed",
    endedAt: iso(ended),
    failure: "The runner did not connect within 2 minutes",
    line: "The server at Hetzner was not ready in time",
    timedOut: true,
  });
  return { now, api: detail(now, issueVm, [vm]) };
}

const detailed = async (page: Page) => await showIssueView(page, "detailed");
const READY = ".work-progress, [data-issue-vm-page]";

const scenarios: [string, { now: string; api: Record<string, unknown> }][] = [
  ...PHASES.map((name, index) => [`vm${name}`, phase(index)] as [string, ReturnType<typeof phase>]),
  ["vmfailed", failed()],
  ["vmlistedwaiting", listed(0)],
  ["vmlistedpackages", listed(3)],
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
