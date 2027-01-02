import { shown } from "../src/dashboard/test/place";
import type { IssueDetail, WorkFacts } from "../src/outside-requests";

export const NOW = new Date("2026-12-21T16:00:00.000Z");
const MINUTE = 60_000;
export const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE).toISOString();

export const REPO = "acme/platform";
export const OTHER_REPO = "acme/secret";

export const STATUS: WorkFacts["status"] = {
  ...{ means: "working", code: "running", line: "Running", facts: {}, outcome: null },
  ...{ who: null, act: null, step: null, silent: 0 },
  ...{ since: null, until: null, lastSignalAt: null },
};

function base(id: string, overrides: Partial<WorkFacts>): WorkFacts {
  return {
    id,
    status: STATUS,
    title: `Work ${id}`,
    ...shown("slot"),
    project: null,
    blockers: [],
    agent: "claude",
    attempts: 1,
    runId: `run-${id}`,
    branch: `paws/${id.toLowerCase()}`,
    pr: null,
    links: [],
    version: 3,
    stateTimes: { since: ago(120), until: NOW.toISOString(), current: "slot", states: [] },
    mergeQueue: { repository: REPO, position: 1, total: 1, ahead: null },
    ...overrides,
  };
}

export const EXAMPLES = {
  queued: base("PAS-1", {
    ...shown("slot"),
    queue: { position: 2, busySlots: 4, totalSlots: 4 },
    doing: { kind: "slot", runners: [], since: ago(10) },
  }),
  executing: base("PAS-2", {
    ...shown("agent"),
    doing: { kind: "running", runners: ["mac-mini-1"], since: ago(8), phase: "agent" },
    currentPhase: {
      code: "agent_turn",
      text: "The agent is working.",
      kind: "working",
      since: ago(8),
      lastSignalAt: ago(1),
    },
  }),
  quotaWait: base("PAS-3", {
    ...shown("agent"),
    usageWait: { agent: "claude", until: ago(-45), checkedAt: ago(2) },
    doing: { kind: "paused", runners: [], since: ago(20), until: ago(-45), agent: "claude" },
  }),
  capacityWait: base("PAS-4", {
    ...shown("slot"),
    queue: {
      position: 1,
      busySlots: 2,
      totalSlots: 2,
      waitingFor: { kind: "runner", text: "No runner for this repository is online." },
    },
  }),
  approvalHold: base("PAS-5", {
    ...shown("answer"),
    doing: { kind: "person", runners: [], since: ago(30), question: "Approve the failed rule?" },
  }),
  failed: base("PAS-6", {
    ...shown("cancelled"),
    stateTimes: { since: ago(300), until: ago(60), current: null, states: [] },
  }),
  merged: base("PAS-7", {
    ...shown("merged"),
    pr: {
      number: 42,
      url: `https://github.com/${REPO}/pull/42`,
      state: "merged",
      head: "abc123",
      mergedAt: ago(30),
      ci: { state: "passed", failed: [], at: ago(40) },
    },
    stateTimes: { since: ago(300), until: ago(30), current: null, states: [] },
  }),
  staleRunning: base("PAS-8", { ...shown("agent") }),
  silentRunner: base("PAS-9", {
    ...shown("agent"),
    doing: { kind: "running", runners: ["mac-mini-2"], since: ago(40), phase: "agent" },
    currentPhase: {
      code: "agent_turn",
      text: "The agent is working.",
      kind: "working",
      since: ago(40),
      lastSignalAt: ago(20),
    },
  }),
  hidden: base("PAS-99", {
    ...shown("agent"),
    title: "Secret work",
    mergeQueue: { repository: OTHER_REPO, position: 1, total: 1, ahead: null },
    doing: { kind: "running", runners: ["shared-runner"], since: ago(5) },
  }),
} satisfies Record<string, WorkFacts>;

export const ALL_ITEMS: WorkFacts[] = Object.values(EXAMPLES);

export const CHECK_DETAILS: Record<string, Omit<IssueDetail, "issue">> = {
  "PAS-5": {
    statusParts: { detail: null, steps: [], rounds: [] },
    blocks: ["PAS-10"],
    followUps: [],
    verdicts: [
      {
        itemId: "PAS-5",
        runId: "run-PAS-5",
        decision: "blocked",
        attempt: 2,
        maxAttempts: 3,
        summary: "A rule failed.",
        failingCheck: "no-raw-sql",
        baseSha: "base1",
        headSha: "head2",
        sealed: false,
        links: [],
        checks: [
          { id: "test", kind: "command", state: "passed", command: "bun test", detail: null },
          {
            id: "no-raw-sql",
            kind: "rule",
            state: "failed",
            command: "probe",
            detail: "Raw SQL outside src/db.",
            approval: {
              state: "waiting",
              questionId: "q1",
              head: "head2",
              by: null,
              reason: null,
              at: null,
            },
          },
          { id: "lint", kind: "command", state: "pending", command: "bun run lint", detail: null },
        ],
        attempts: [
          {
            number: 1,
            decision: "rejected",
            startedAt: ago(90),
            baseSha: "base1",
            headSha: "head1",
            policyDigest: null,
            checks: [
              {
                id: "test",
                kind: "command",
                state: "failed",
                command: "bun test",
                detail: "2 failed",
                exitCode: 1,
              },
            ],
          },
          {
            number: 2,
            decision: "blocked",
            startedAt: ago(40),
            baseSha: "base1",
            headSha: "head2",
            policyDigest: null,
            checks: [
              {
                id: "test",
                kind: "command",
                state: "passed",
                command: "bun test",
                detail: null,
                exitCode: 0,
              },
              {
                id: "no-raw-sql",
                kind: "rule",
                state: "failed",
                command: "probe",
                detail: "Raw SQL outside src/db.",
                approval: {
                  state: "waiting",
                  questionId: "q1",
                  head: "head2",
                  by: null,
                  reason: null,
                  at: null,
                },
              },
            ],
          },
        ],
      },
    ],
  },
  "PAS-7": {
    statusParts: { detail: null, steps: [], rounds: [] },
    blocks: [],
    followUps: [{ identifier: "PAS-70", title: "Follow-up", ...shown("slot") }],
    verdicts: [
      {
        itemId: "PAS-7",
        decision: "accepted",
        attempt: 1,
        maxAttempts: 3,
        summary: "Accepted.",
        failingCheck: null,
        baseSha: "base0",
        headSha: "abc000",
        sealed: true,
        links: [],
        checks: [
          { id: "test", kind: "command", state: "passed", command: "bun test", detail: null },
        ],
      },
    ],
  },
};
