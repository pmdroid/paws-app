import {
  issueListItem,
  parseOverviewResponse,
  overviewQuestion,
  type OverviewIssue,
  type OverviewResponse,
  type QuestionCard,
  type QuestionDetailResponse,
  type QuestionListResponse,
  type IssueDetailResponse,
  type IssueListResponse,
  type MergeQueueResponse,
  type StatusCheck,
  type StatusCiRound,
  type StatusCurrentPhase,
  type StatusDeadDelivery,
  type StatusEvidence,
  type StatusItem,
  type Means,
  type StatusItemEvent,
  type StatusItemRisk,
  type StatusTrackerAlert,
  type StatusMergedTimes,
  type StatusMergeEntry,
  type StatusMergeOutcome,
  type StatusProject,
  type StatusPushOutage,
  type StatusQuestion,
  type StatusRun,
  type StatusSource,
  type StatusVerdict,
  type WorkStatus,
  type WorkStatusStep,
} from "../src/contract";
import type { CloseoutView } from "../src/client/closeout";
import type { Route } from "../src/client/route";

type StatusFacts = Pick<StatusItem, "state" | "blockers" | "currentPhase"> & {
  status?: WorkStatus | undefined;
  workState?: string | undefined;
};
const BUILD = "Build it";
const CHECK = "Check and review it";
const MERGE = "Merge the commit that passed";
const SAID: Record<StatusItem["state"], readonly [Means, string, string, string | null]> = {
  queued: ["not_started", "not_started", "Not started", null],
  planning: ["working", "running", "Running", BUILD],
  running: ["working", "running", "Running", BUILD],
  verifying: ["working", "running", "Running", CHECK],
  awaiting_input: ["person", "question", "Waiting for your answer", BUILD],
  needs_human: ["person", "needs_human", "Stopped and needs a person", CHECK],
  merge_queue: ["waiting", "merge_turn", "Waiting for its merge turn", MERGE],
  merged: ["done", "merged", "Merged", null],
  completed: ["done", "completed", "Completed", null],
  stopped: ["cancelled", "stopped", "Stopped", null],
};
const KINDS: Record<StatusCurrentPhase["kind"], Means> = {
  ...({ working: "working", waiting: "waiting", attention: "person" } as const),
  ...({ inactive: "paused", unknown: "unknown" } as const),
};
export function workStatus(over: Partial<WorkStatus> = {}): WorkStatus {
  return {
    ...{ means: "working", code: "running", line: "Running", facts: {}, who: null, act: null },
    ...{ since: null, until: null, lastSignalAt: null, outcome: null, step: null, silent: 0 },
    ...over,
  };
}
export const workStep = (over: Partial<WorkStatusStep> & Pick<WorkStatusStep, "id" | "title">) =>
  ({
    ...{ means: "not_started", code: "not_started", line: "Not started", facts: {}, who: null },
    ...{ act: null, since: null, until: null, lastSignalAt: null, plugin: null, optional: false },
    ...{ again: false, tries: null, asks: false, silent: false },
    ...over,
  }) satisfies WorkStatusStep;
const stepNamed = (title: string) => ({ run: null, id: title, title, plugin: null });
/* Why: The demo data says where the work stands. The server would say this about it. */
export function statusFixture(work: StatusFacts): WorkStatus {
  if (work.status) return work.status;
  const [means, code, line, title] = SAID[work.state];
  const outcome = work.state === "merged" || work.state === "completed" ? work.state : null;
  if (work.workState === "paused")
    return workStatus({ means: "paused", code: "paused", line: "Paused" });
  if (work.workState === "failed")
    return workStatus({ means: "failed", code: "failed", line: "Failed" });
  const phase = work.currentPhase;
  if (phase)
    return workStatus({
      ...{ means: KINDS[phase.kind], code: phase.code, line: phase.text, outcome },
      ...{ since: phase.since, lastSignalAt: phase.lastSignalAt },
    });
  if (work.state === "queued" && work.blockers.length)
    return workStatus({
      ...{ means: "waiting", code: "blocked", line: `Waiting for ${work.blockers.join(", ")}` },
    });
  return workStatus({ means, code, line, outcome, step: title === null ? null : stepNamed(title) });
}
export type FixtureItem = Omit<StatusItem, "status"> & { status?: WorkStatus };
export const withStatus = (work: FixtureItem): StatusItem => ({
  ...work,
  status: statusFixture(work),
});

export interface FullStatus {
  source: StatusSource;
  generatedAt: string;
  project: StatusProject;
  items: FixtureItem[];
  runs: StatusRun[];
  questions: StatusQuestion[];
  verdicts: StatusVerdict[];
  mergeQueue: StatusMergeEntry[];
  mergeHistory?: StatusMergeOutcome[];
  evidence?: StatusEvidence[];
  ciRounds?: StatusCiRound[];
  dead?: StatusDeadDelivery[];
  trackerAlerts?: StatusTrackerAlert[];
  pushOutages?: StatusPushOutage[];
  mergedTimes?: StatusMergedTimes;
  risk?: StatusItemRisk | null;
}

const AT = "2026-10-09T22:15:00.000Z";
const AUDIT = { id: "linear-audit", name: "Audit log export" };

const FIXTURE: FullStatus = {
  source: "live",
  generatedAt: AT,
  project: {
    name: "Platform",
    team: "ENG",
    repo: "acme/platform",
    workspace: "acme",
  },
  items: [
    item({
      id: "ENG-104",
      title: "Admin export UI",
      state: "queued",
      agent: "Gemini",
      assignee: "Aisha Khan",
      owner: "Aisha Khan",
      project: AUDIT,
      blockers: ["ENG-101", "ENG-102", "ENG-103"],
      attempts: 0,
      branch: "aisha/eng-104-admin-export-ui",
      runId: null,
      pr: null,
    }),
    item({
      id: "ENG-103",
      title: "Signed URL delivery",
      state: "awaiting_input",
      agent: "Claude",
      assignee: "Jonas Berg",
      owner: "Jonas Berg",
      project: AUDIT,
      blockers: [],
      attempts: 0,
      branch: "jonas/eng-103-signed-url",
      runId: "r-103",
      pr: null,
    }),
    item({
      id: "ENG-102",
      title: "CSV / JSON formatters",
      state: "running",
      agent: "Gemini",
      assignee: "Aisha Khan",
      owner: "Aisha Khan",
      project: null,
      blockers: [],
      attempts: 0,
      branch: "aisha/eng-102-formatters",
      runId: "r-102",
      pr: null,
    }),
    item({
      id: "ENG-101",
      title: "Export job worker",
      state: "merge_queue",
      agent: "Codex",
      assignee: "Jonas Berg",
      owner: "Jonas Berg",
      project: AUDIT,
      blockers: [],
      attempts: 1,
      branch: "jonas/eng-101-export-job-worker",
      runId: "r-101",
      pr: 479,
      timeline: [
        step("2026-10-09T20:58:00.000Z", "queued", "running", "dispatched"),
        step("2026-10-09T21:20:00.000Z", "running", "verifying", "turn_ended"),
        {
          ...step("2026-10-09T21:31:00.000Z", "verifying", "queued", "restart"),
          kind: "restart",
          reason: "findings",
        },
        step("2026-10-09T21:33:00.000Z", "queued", "running", "dispatched"),
        step("2026-10-09T21:52:00.000Z", "running", "verifying", "turn_ended"),
        step("2026-10-09T22:04:00.000Z", "verifying", "merge_queue", "closeout_accepted"),
      ],
    }),
    item({
      id: "ENG-100",
      title: "Retention policy enforcement job",
      state: "awaiting_input",
      agent: "Claude",
      assignee: "Jonas Berg",
      owner: "Jonas Berg",
      project: AUDIT,
      blockers: [],
      attempts: 3,
      branch: "jonas/eng-100-retention-policy",
      runId: "r-100",
      pr: null,
    }),
    item({
      id: "ENG-99",
      title: "Audit event schema v2",
      state: "merged",
      agent: "Claude",
      assignee: "Jonas Berg",
      owner: "Jonas Berg",
      project: null,
      blockers: [],
      attempts: 1,
      branch: "jonas/eng-99-audit-event-schema",
      runId: "r-99",
      pr: 474,
    }),
  ],
  runs: [
    {
      id: "r-102",
      itemId: "ENG-102",
      state: "running",
      agent: "Gemini",
      reviewer: "Codex",
      startedAt: "2026-10-09T21:40:00.000Z",
      attempt: 0,
      summary: "Streaming CSV and JSON formatters. Typecheck is clean; unit tests are next.",
      activity: [
        {
          at: "2026-10-09T21:40:00.000Z",
          kind: "system",
          text: "ACP session started with Gemini.",
        },
        {
          at: "2026-10-09T21:48:00.000Z",
          kind: "thought",
          text: "Formatters must stream. Exports can pass a million rows.",
        },
        { at: "2026-10-09T21:55:00.000Z", kind: "tool", text: "edit packages/audit/format/csv.ts" },
        { at: "2026-10-09T22:08:00.000Z", kind: "ok", text: "typecheck: 0 errors" },
      ],
      links: [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-102" }],
    },
    {
      id: "r-103",
      itemId: "ENG-103",
      state: "awaiting_input",
      agent: "Claude",
      reviewer: "Codex",
      startedAt: "2026-10-09T21:20:00.000Z",
      attempt: 0,
      summary: "Parked on Q-41. The presigned URL expiry is not in the issue.",
      activity: [
        {
          at: "2026-10-09T21:20:00.000Z",
          kind: "system",
          text: "ACP session started with Claude.",
        },
        { at: "2026-10-09T21:50:00.000Z", kind: "tool", text: "edit apps/api/exports/deliver.ts" },
        {
          at: "2026-10-09T22:01:00.000Z",
          kind: "elicitation",
          text: "ask_team → Q-41. Run parked until Linear gets an answer.",
        },
      ],
      links: [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-103" }],
    },
    {
      id: "r-101",
      itemId: "ENG-101",
      state: "done",
      agent: "Codex",
      reviewer: "Claude",
      startedAt: "2026-10-09T19:10:00.000Z",
      attempt: 1,
      summary: "Closeout accepted on attempt 1. Pull request is in the merge queue.",
      activity: [
        {
          at: "2026-10-09T20:55:00.000Z",
          kind: "ok",
          text: "Closeout beforePR accepted (attempt 1).",
        },
        { at: "2026-10-09T21:05:00.000Z", kind: "action", text: "Opened PR #479." },
      ],
      links: [
        { label: "Linear", href: "https://linear.app/acme/issue/ENG-101" },
        { label: "PR #479", href: "https://github.com/acme/platform/pull/479" },
      ],
    },
    {
      id: "r-100",
      itemId: "ENG-100",
      state: "done",
      agent: "Claude",
      reviewer: "Codex",
      startedAt: "2026-10-09T18:30:00.000Z",
      attempt: 3,
      summary: "Closeout requirement unit failed three times. The item is exhausted.",
      activity: [
        {
          at: "2026-10-09T20:40:00.000Z",
          kind: "err",
          text: "unit failed: retention.test.ts keeps rows under legal hold (expected 0, received 14).",
        },
        {
          at: "2026-10-09T20:40:30.000Z",
          kind: "elicitation",
          text: "Escalated to the team as Q-40.",
        },
      ],
      links: [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-100" }],
    },
    {
      id: "r-99",
      itemId: "ENG-99",
      state: "done",
      agent: "Claude",
      reviewer: "Codex",
      startedAt: "2026-10-09T16:00:00.000Z",
      attempt: 1,
      summary: "Merged PR #474 into main.",
      activity: [{ at: "2026-10-09T20:15:00.000Z", kind: "ok", text: "Merged PR #474 into main." }],
      links: [
        { label: "Linear", href: "https://linear.app/acme/issue/ENG-99" },
        { label: "PR #474", href: "https://github.com/acme/platform/pull/474" },
      ],
    },
  ],
  questions: [
    {
      id: "Q-41",
      itemId: "ENG-103",
      runId: "r-103",
      title: "How long should export download links stay valid?",
      body: "The presigned URL needs an expiry. The epic only says “secure download link”.",
      context: "apps/api/exports/deliver.ts\nexpiresIn: /* ??? seconds */",
      kind: "decision",
      urgency: "blocking",
      options: ["15 minutes", "24 hours", "7 days (max for SigV4)"],
      recommendedOption: 1,
      answerable: false,
      askedAt: "2026-10-09T22:01:00.000Z",
      claimedBy: "Jonas Berg",
      links: [{ label: "Answer in Linear", href: "https://linear.app/acme/issue/ENG-103" }],
    },
    {
      id: "Q-40",
      itemId: "ENG-100",
      runId: "r-100",
      title: "Closeout requirement unit exhausted (3/3)",
      body: "The same legal-hold test failed three times. Closeout stopped further attempts on this item.",
      context: "FAIL retention.test.ts\nexpected deletions: 0\nreceived deletions: 14",
      kind: "exhausted",
      urgency: "blocking",
      options: [
        "Give guidance and retry with a new item id",
        "Reassign to Codex",
        "Take over manually",
        "Cancel the item",
      ],
      recommendedOption: 0,
      answerable: false,
      askedAt: "2026-10-09T20:40:00.000Z",
      claimedBy: null,
      links: [{ label: "Answer in Linear", href: "https://linear.app/acme/issue/ENG-100" }],
    },
  ],
  verdicts: [
    {
      itemId: "ENG-101",
      decision: "accepted",
      attempt: 1,
      maxAttempts: 3,
      summary: "All applicable requirements passed on a fresh head. Report is sealed.",
      failingCheck: null,
      baseSha: "a1c9e07",
      headSha: "b7e21aa",
      sealed: true,
      checks: [
        ran(check("typecheck", "command", "passed", "bun run typecheck", null), {
          elapsedMs: 8_400,
          exitCode: 0,
          stdout: "$ tsc --noEmit\n\u001b[32m✓\u001b[0m no type errors\n",
        }),
        ran(check("unit", "command", "passed", "bun test", null), {
          elapsedMs: 21_300,
          exitCode: 0,
          stdout:
            "bun test v1.4.2\n\n\u001b[32m✓\u001b[0m export worker > writes a manifest \u001b[2m[12ms]\u001b[0m\n\u001b[32m✓\u001b[0m export worker > retries a failed upload \u001b[2m[30ms]\u001b[0m\n\n \u001b[1m\u001b[32m48 pass\u001b[0m\n 0 fail\n",
        }),
        check(
          "adversarial-review",
          "review",
          "passed",
          "reviewer Codex, different session",
          "0 findings at P1",
        ),
      ],
      links: [
        { label: "Linear", href: "https://linear.app/acme/issue/ENG-101" },
        { label: "PR #479", href: "https://github.com/acme/platform/pull/479" },
      ],
    },
    {
      itemId: "ENG-100",
      decision: "exhausted",
      attempt: 3,
      maxAttempts: 3,
      summary: "Retry budget for this item is used up. A person decides what happens next.",
      failingCheck: "unit",
      baseSha: "a1c9e07",
      headSha: "91fd0c4",
      sealed: false,
      checks: retentionChecks(3),
      attempts: [1, 2, 3].map((number) => ({
        number,
        decision: number === 3 ? ("exhausted" as const) : ("rejected" as const),
        startedAt: `2026-10-09T${18 + number}:${number === 3 ? "38" : "10"}:00.000Z`,
        baseSha: "a1c9e07",
        headSha: ["4d02b1e", "6ae7f93", "91fd0c4"][number - 1]!,
        policyDigest: null,
        checks: retentionChecks(number),
      })),
      links: [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-100" }],
    },
  ],
  mergeQueue: [
    {
      position: 1,
      itemId: "ENG-101",
      repository: "acme/platform",
      enqueuedAt: "2026-10-09T21:05:00.000Z",
      acceptedAt: "2026-10-09T21:05:00.000Z",
      waitingFor: "ci",
      wait: { code: "branch_updated", main: "a1c9e07" },
      detail: "Branch updated onto main a1c9e07, waiting for CI.",
      settings: { order: "queue", mainMoved: "ci", rule: null },
      steps: [
        { name: "Rebase onto main", state: "run", detail: "a1c9e07 → main" },
        { name: "Re-run Closeout", state: "wait", detail: "evidence goes stale after a rebase" },
        { name: "Required check closeout-verified", state: "wait", detail: null },
        { name: "Squash merge", state: "wait", detail: null },
      ],
    },
  ],
  mergeHistory: [
    {
      itemId: "ENG-99",
      repository: "acme/platform",
      outcome: "merged",
      reason: null,
      at: "2026-10-09T20:15:00.000Z",
      settings: { order: "queue", mainMoved: "ci", rule: null },
    },
  ],
};

export function fullStatusFixture(): FullStatus {
  return structuredClone(FIXTURE);
}

export function issueCiFixture() {
  const head = "b7e21aa".padEnd(40, "0");
  const at = "2026-10-09T20:40:00.000Z";
  const ciRuns: NonNullable<IssueDetailResponse["ciRuns"]> = [
    {
      head,
      kind: "candidate",
      runId: 81,
      attempt: 2,
      status: "completed",
      conclusion: "failure",
      updatedAt: at,
      completedAt: at,
      url: "https://github.com/acme/platform/actions/runs/81/attempts/2",
      failedJobs: [
        {
          name: "test (2/6)",
          tests: [
            { name: "retries a failed upload", location: "test/export-worker.test.ts:124" },
            { name: "cleans up a partial upload", location: "test/export-worker.test.ts:219" },
          ],
        },
      ],
    },
    {
      head,
      kind: "pull_request",
      runId: 82,
      attempt: 1,
      status: "in_progress",
      conclusion: null,
      updatedAt: at,
      completedAt: null,
      url: "https://github.com/acme/platform/actions/runs/82/attempts/1",
      failedJobs: [],
    },
  ];
  const verdict = fullStatusFixture().verdicts.find((entry) => entry.itemId === "ENG-101")!;
  verdict.headSha = head;
  verdict.checks = [check("test", "command", "pending", "bun test", null)];
  verdict.decision = "running";
  verdict.sealed = false;
  return { ciRuns, verdict };
}

export function issueResource(full: FullStatus, id: string): IssueDetailResponse {
  const mine = <T extends { itemId: string }>(entries: readonly T[] | undefined): T[] =>
    structuredClone(entries ?? []).filter((entry) => entry.itemId === id);
  const sessions = structuredClone(full.items)
    .map(withStatus)
    .filter((entry) => entry.id === id);
  const issue = sessions.find((entry) => entry.endedAt === undefined) ?? sessions[0]!;
  return {
    source: full.source,
    generatedAt: full.generatedAt,
    project: structuredClone(full.project),
    issue,
    earlierSessions: sessions.filter((entry) => entry !== issue),
    blocks: [
      ...new Set(
        full.items
          .filter((entry) => entry.id !== id && entry.blockers.includes(id))
          .map((entry) => entry.id),
      ),
    ],
    risk: structuredClone(full.risk ?? null),
    runs: mine(full.runs),
    questions: mine(full.questions),
    verdicts: mine(full.verdicts),
    evidence: mine(full.evidence),
    ciRounds: mine(full.ciRounds),
    mergeQueue: mine(full.mergeQueue),
    mergeHistory: mine(full.mergeHistory),
    dead: mine(full.dead),
    followUps: [],
    statusParts: { detail: null, steps: [], rounds: [] },
  };
}

export function issueList(full: FullStatus): IssueListResponse {
  return structuredClone({
    source: full.source,
    generatedAt: full.generatedAt,
    project: full.project,
    issues: full.items.map((entry) => issueListItem(withStatus(entry))),
  });
}

function item(input: {
  id: string;
  title: string;
  state: StatusItem["state"];
  agent: string;
  assignee: string;
  owner: string | null;
  project: { id: string; name: string } | null;
  blockers: string[];
  attempts: number;
  branch: string | null;
  runId: string | null;
  pr: number | null;
  timeline?: StatusItemEvent[];
}): FixtureItem {
  const pr =
    input.pr === null
      ? null
      : { number: input.pr, url: `https://github.com/acme/platform/pull/${input.pr}` };
  return {
    id: input.id,
    title: input.title,
    state: input.state,
    agent: input.agent,
    assignee: input.assignee,
    owner: input.owner,
    project: input.project,
    blockers: input.blockers,
    attempts: input.attempts,
    branch: input.branch,
    runId: input.runId,
    pr,
    source: { label: "Linear", url: `https://linear.app/acme/issue/${input.id}` },
    links: pr === null ? [] : [{ label: `PR #${pr.number}`, href: pr.url }],
    ...(input.timeline ? { timeline: input.timeline } : {}),
  };
}

function step(at: string, from: string, to: string, event: string): StatusItemEvent {
  return { at, kind: "transition", from, to, event, reason: null, actor: null };
}

type DemoCheck = StatusCheck;

function ran(base: DemoCheck, result: Partial<DemoCheck>): DemoCheck {
  return { ...base, attempt: 1, ...result };
}

function retentionChecks(attempt: number): DemoCheck[] {
  return [
    ran(check("typecheck", "command", "passed", "bun run typecheck", null), {
      attempt,
      elapsedMs: 7_900,
      exitCode: 0,
      stdout: "$ tsc --noEmit\n\u001b[32m✓\u001b[0m no type errors\n",
    }),
    ran(
      check(
        "unit",
        "command",
        "failed",
        "bun test",
        "retention.test.ts keeps rows under legal hold: expected 0 deletions, received 14",
      ),
      {
        attempt,
        elapsedMs: 18_200,
        exitCode: 1,
        stdout:
          "bun test v1.4.2\n\nretention.test.ts:\n\u001b[32m✓\u001b[0m retention > deletes expired rows \u001b[2m[9ms]\u001b[0m\n\u001b[31m✗\u001b[0m retention > keeps rows under legal hold \u001b[2m[14ms]\u001b[0m\n\n \u001b[1m\u001b[32m31 pass\u001b[0m\n \u001b[1m\u001b[31m1 fail\u001b[0m\n",
        stderr:
          "\u001b[1m\u001b[31merror\u001b[0m: expect(received).toBe(expected)\n\n  Expected: \u001b[32m0\u001b[0m\n  Received: \u001b[31m14\u001b[0m\n\n      at apps/api/retention.test.ts:58:31\n",
      },
    ),
  ];
}

function check(
  id: string,
  kind: StatusCheck["kind"],
  state: StatusCheck["state"],
  command: string,
  detail: string | null,
): StatusCheck {
  return { id, kind, state, command, detail };
}

export const FIXTURE_PROBE_SHA = `sha256:${"3f9a1c27e4b0".repeat(5)}d2c4`;

export function withRuleResults(full: FullStatus): FullStatus {
  const head = "91fd0c4";
  const rule = (id: string, state: StatusCheck["state"], exitCode: number, elapsedMs: number) =>
    ran(
      check(
        id,
        "rule",
        state,
        `bun .agents/probes/${id}.ts --base a1c9e07 --head ${head} --repo .`,
        null,
      ),
      {
        attempt: 3,
        elapsedMs,
        exitCode,
        probeSha256: FIXTURE_PROBE_SHA,
      },
    );
  const rules: StatusCheck[] = [
    rule("migrations-append-only", "passed", 0, 640),
    {
      ...rule("restart-and-ask-from-loop", "failed", 1, 1_310),
      stdout:
        "src/merge/lane.ts:212 applies blocking_question outside src/loop\nsrc/merge/lane.ts:240 calls ask() outside src/loop\n",
      findings: "P1 finding: Only src/loop applies blocking_question or opens a question.",
    },
    {
      ...rule("api-contract", "failed", 1, 2_080),
      stdout: 'src/dashboard/src/contract.ts: StatusCheck.kind narrowed: removed "evidence"\n',
      approval: {
        state: "waiting",
        questionId: "q-rule-100",
        head,
        by: null,
        reason: null,
        at: null,
      },
    },
    {
      ...rule("runner-protocol-strict", "failed", 1, 920),
      approval: {
        state: "approved",
        questionId: null,
        head,
        by: "Ada Lovelace",
        reason: "Runners on the last release ignore this event; the field is optional.",
        at: "2026-10-09T21:02:00.000Z",
      },
    },
    {
      ...rule("closeout-policy-digest", "failed", 1, 450),
      approval: {
        state: "bypassed",
        questionId: null,
        head,
        by: "Grace Hopper",
        reason: "The policy digest changes on purpose in this commit.",
        at: "2026-10-09T21:05:00.000Z",
      },
    },
  ];
  const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-100")!;
  const last = verdict.attempts!.at(-1)!;
  last.checks = [...rules, ...last.checks];
  last.skippedRules = ["runner-protocol-docs", "settings-copy"];
  verdict.checks = [...rules, ...verdict.checks];
  verdict.skippedRules = last.skippedRules;
  return full;
}

export const FIXTURE_RULECHECK_DIGEST = `sha256:4929fd14${"0".repeat(48)}ee10d247`;

export function withRulecheckFindings(full: FullStatus): FullStatus {
  const finding = (ruleId: string, path: string, line: number, remediation: string) => ({
    ruleId,
    path,
    line,
    column: 15,
    byteStart: 0,
    byteEnd: 10,
    remediation,
  });
  const findings = [
    finding(
      "tests/no-fixed-sleep",
      "test/ci-recheck.test.ts",
      220,
      "Wait for a completion signal, never a fixed sleep.",
    ),
    finding(
      "imports/module-index",
      "src/merge/lane.ts",
      12,
      "Import another module only through its index.ts.",
    ),
  ];
  const result = {
    resultVersion: 1,
    command: "check",
    outcome: "violation",
    exitCode: 1,
    tools: { evaluator: "rulecheck 0.2.1", builder: "rulecheck-builder 0.1.0" },
    policy: {
      version: 1,
      sha256: FIXTURE_RULECHECK_DIGEST,
      idPrefix: null,
      ruleIds: ["tests/no-fixed-sleep", "imports/module-index", "docs/links", "db/raw-sql"],
    },
    source: { mode: "working-tree", commit: null },
    findings,
    diagnostics: [],
  };
  const rule: StatusCheck = {
    ...check("rules", "rule", "failed", "bun .agents/probes/rulecheck-change.ts", null),
    attempt: 3,
    exitCode: 1,
    elapsedMs: 2_400,
    probeSha256: FIXTURE_PROBE_SHA,
    stdout: `${findings.map((entry) => `${entry.path}:${entry.line}:${entry.column}: [${entry.ruleId}] ${entry.remediation}`).join("\n")}\nrulecheck-result: ${JSON.stringify(result)}\n`,
  };
  const verdict = full.verdicts.find((entry) => entry.itemId === "ENG-100")!;
  const last = verdict.attempts!.at(-1)!;
  last.checks = [rule, ...last.checks];
  verdict.checks = [rule, ...verdict.checks];
  return full;
}

export function pageData(
  full: FullStatus,
  route: Route,
): {
  route: Route;
  issues: IssueListResponse;
  issue: IssueDetailResponse | null;
  overview: OverviewResponse;
  mergeQueue: MergeQueueResponse | null;
} {
  const issue = route.view === "issues" && route.id !== null ? route.id : undefined;
  const known = issue !== undefined && full.items.some((entry) => entry.id === issue);
  return {
    route,
    issues: issueList(full),
    issue: known ? issueResource(full, issue) : null,
    overview: overviewOf(full),
    mergeQueue: route.view === "mergeQueue" ? mergeQueueOf(full) : null,
  };
}

export function mergeQueueOf(full: FullStatus): MergeQueueResponse {
  return {
    source: full.source,
    generatedAt: full.generatedAt,
    project: full.project,
    entries: full.mergeQueue,
    history: full.mergeHistory ?? [],
    issues: full.items.map((entry) => {
      const { id, title, owner, project, pr, branch, mergePhase } = entry;
      const row = { id, title, owner, project, pr, branch, status: statusFixture(entry) };
      return mergePhase ? { ...row, mergePhase } : row;
    }),
    pushOutages: full.pushOutages ?? [],
  };
}

export function questionCardFixture(id: string, itemId = "PAS-1"): QuestionCard {
  return {
    id,
    itemId,
    runId: null,
    title: `Question ${id}`,
    body: "Which way?",
    context: "",
    kind: "decision",
    urgency: "blocking",
    options: ["Left", "Right"],
    recommendedOption: null,
    answerable: false,
    askedAt: "2026-11-02T08:00:00.000Z",
    claimedBy: null,
    links: [{ label: "Answer in Linear", href: "https://linear.app/paws/issue/PAS-1" }],
    issue: { id: itemId, title: "Ship it", agent: "claude" },
  };
}

export function questionCards(full: Pick<FullStatus, "questions" | "items">): QuestionCard[] {
  return full.questions.map((question) => {
    const owner = full.items.find((entry) => entry.id === question.itemId);
    return {
      ...question,
      issue: {
        id: question.itemId,
        title: owner?.title ?? question.itemId,
        agent: owner?.agent ?? "Paws",
      },
    };
  });
}

export function questionReaders(
  full: Pick<FullStatus, "questions" | "items" | "source" | "generatedAt">,
) {
  return {
    questions: (): QuestionListResponse => ({
      source: full.source,
      generatedAt: full.generatedAt,
      questions: questionCards(full),
    }),
    question: (id: string): QuestionDetailResponse | null => {
      const question = questionCards(full).find((entry) => entry.id === id);
      return question ? { source: full.source, generatedAt: full.generatedAt, question } : null;
    },
  };
}

function inboxFixture(work: FixtureItem, at: string): OverviewIssue["inbox"] {
  const { id, state, pr } = work;
  if (state === "merged")
    return { kind: state, id, at, text: pr ? `Merged #${pr.number}` : "Merged" };
  if (!pr || state === "completed" || state === "stopped") return undefined;
  return { kind: "pull", id: `${pr.number}`, at, text: `Pull request #${pr.number} is open` };
}

export function overviewOf(full: FullStatus): OverviewResponse {
  const mergeEntries = new Map(full.mergeQueue.map((entry) => [entry.itemId, entry]));
  const runs = new Map(full.runs.map((run) => [run.id, run]));
  const parsed = parseOverviewResponse(
    JSON.parse(
      JSON.stringify({
        source: full.source,
        generatedAt: full.generatedAt,
        issues: full.items.map((issue) => {
          const run = issue.runId ? runs.get(issue.runId) : undefined;
          const verdict = full.verdicts.find((entry) => entry.itemId === issue.id);
          return {
            ...withStatus(issue),
            inbox: inboxFixture(issue, full.generatedAt),
            mergeDetail: mergeEntries.get(issue.id)?.detail ?? undefined,
            ciWait: mergeEntries.get(issue.id)?.ciWait,
            run: run ? { state: run.state, usagePause: run.usagePause } : null,
            verdict: verdict
              ? {
                  decision: verdict.decision,
                  attempt: verdict.attempt,
                  maxAttempts: verdict.maxAttempts,
                  failingCheck: verdict.failingCheck,
                }
              : null,
          };
        }),
        questions: full.questions.map(overviewQuestion),
        mergedTimes: full.mergedTimes ?? null,
        trackerAlerts: full.trackerAlerts ?? [],
        pushOutages: full.pushOutages ?? [],
        mergeQueueCount: full.items.filter((entry) => entry.state === "merge_queue").length,
      }),
    ),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.response;
}

export function fixtureProvider(full: FullStatus | (() => FullStatus)): {
  issues(): IssueListResponse;
  issue(id: string): IssueDetailResponse | null;
  overview(): OverviewResponse;
  mergeQueue(): MergeQueueResponse;
  questions(): QuestionListResponse;
  question(id: string): QuestionDetailResponse | null;
  checkLog(request: {
    itemId: string;
    attempt: number;
    checkId: string;
    run: string | null;
  }): { stdout: string; stderr: string } | null;
} {
  const read = typeof full === "function" ? full : () => full;
  return {
    issues: () => issueList(read()),
    issue: (id) =>
      read().items.some((entry) => entry.id === id) ? issueResource(read(), id) : null,
    overview: () => overviewOf(read()),
    mergeQueue: () => mergeQueueOf(read()),
    questions: () => questionReaders(read()).questions(),
    question: (id) => questionReaders(read()).question(id),
    checkLog: ({ itemId, attempt, checkId }) => {
      const status = read();
      const attempts = status.verdicts
        .filter((verdict) => verdict.itemId === itemId)
        .flatMap((verdict) =>
          verdict.attempts?.length
            ? verdict.attempts
            : [{ number: Math.max(verdict.attempt, 1), checks: verdict.checks }],
        );
      const found = attempts
        .find((entry) => entry.number === attempt)
        ?.checks.find((entry) => entry.id === checkId);
      return found ? { stdout: found.stdout ?? "", stderr: found.stderr ?? "" } : null;
    },
  };
}

const ISSUE_FOLDS = /^section\n(rules|risk|history|pr):/;

export function openedView(given: Record<string, boolean> = {}): CloseoutView {
  const open = new Proxy(
    { ...given },
    {
      get: (target, key) =>
        typeof key === "string" && ISSUE_FOLDS.test(key) && !(key in target)
          ? true
          : target[key as string],
    },
  );
  return { attempt: {}, open, wrap: {} };
}
