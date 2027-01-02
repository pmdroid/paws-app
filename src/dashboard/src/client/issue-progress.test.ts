import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import { shown } from "../../test/place";
import type {
  StatusCheck,
  StatusCiRound,
  StatusCloseoutAttempt,
  StatusItem,
  StatusVerdict,
} from "../contract";
import { emptyCloseoutView } from "./closeout";
import {
  attemptStale,
  checkProgress,
  currentHead,
  failedCheckGuidance,
  keptDecisions,
  orderChecks,
  pullRequestRailSection,
} from "./issue-progress";
import { issueChecks, issueViewChecks } from "./issue-view-checks";
import { render } from "./render";

const HEAD = "aaaaaaa1111111";
const NEW_HEAD = "bbbbbbb2222222";
const BASE = "ccccccc3333333";
const NEW_BASE = "ddddddd4444444";

function check(id: string, fields: Partial<StatusCheck> = {}): StatusCheck {
  return { id, kind: "command", state: "passed", command: "bun test", detail: null, ...fields };
}

function attempt(
  number: number,
  fields: Partial<StatusCloseoutAttempt> = {},
): StatusCloseoutAttempt {
  return {
    number,
    decision: "accepted",
    startedAt: "2026-12-20T17:00:00.000Z",
    baseSha: BASE,
    headSha: HEAD,
    policyDigest: null,
    checks: [check("test")],
    ...fields,
  };
}

function verdict(attempts: StatusCloseoutAttempt[], fields: Partial<StatusVerdict> = {}) {
  const last = attempts.at(-1)!;
  return {
    itemId: "ENG-1",
    decision: last.decision,
    attempt: attempts.length,
    maxAttempts: 3,
    summary: "",
    failingCheck: null,
    baseSha: last.baseSha,
    headSha: last.headSha,
    sealed: true,
    checks: last.checks,
    links: [],
    attempts,
    ...fields,
  } satisfies StatusVerdict;
}

test("only the agent pass reused by the selected attempt is shown once", () => {
  const finishedAt = "2026-12-20T16:59:00.000Z";
  const reused = check("test", { reusedFromAgentAt: finishedAt });
  const result = verdict([attempt(1, { checks: [reused] }), attempt(2)]);
  const draw = (number: number, at = finishedAt) => {
    const view = emptyCloseoutView();
    view.attempt[result.itemId] = number;
    return issueChecks({
      snapshot: {
        generatedAt: finishedAt,
        ciRuns: [],
        agentChecks: [
          {
            id: "test",
            state: "passed",
            attempt: 1,
            detail: null,
            command: "bun test",
            startedAt: "2026-12-20T16:58:00.000Z",
            finishedAt: at,
          },
        ],
      },
      item: { id: result.itemId, pr: null, branch: null, ...shown("closeout") },
      verdict: result,
      view,
      engineUrl: null,
      detailed: true,
      context: { head: HEAD, evidence: [], decisionHref: "" },
      open: () => true,
    });
  };
  const first = draw(1);
  expect(first.main.match(/Reused from agent/g)).toHaveLength(1);
  expect(first.agent).toBe("");
  expect(draw(1, "2026-12-20T17:05:00.000Z").agent).toContain("$ bun test");
  const second = draw(2);
  expect(second.main).not.toContain("Reused from agent");
  expect(second.agent).toContain("$ bun test");
});

test("each check state reads as its own kind, and decisions keep their meaning", () => {
  const kinds = (["pending", "running", "passed", "failed", "skipped"] as const).map(
    (state) => checkProgress(check("x", { state })).kind,
  );
  expect(kinds).toEqual(["pending", "running", "passed", "failed", "skipped"]);
  for (const state of ["blocked", "exhausted", "stopped"] as const)
    expect(checkProgress(check("x", { state }))).toEqual({
      kind: "inconclusive",
      label: "Inconclusive",
    });
  const approval = { questionId: null, head: HEAD, by: "Ada", reason: null, at: null };
  expect(
    checkProgress(check("rule", { state: "failed", approval: { ...approval, state: "bypassed" } })),
  ).toEqual({ kind: "passed", label: "Bypassed" });
  expect(
    checkProgress(check("rule", { state: "failed", approval: { ...approval, state: "approved" } }))
      .label,
  ).toBe("Approved");
});

test("failed checks come first, then inconclusive, running and pending", () => {
  const rows = (["passed", "pending", "running", "stopped", "failed", "skipped"] as const).map(
    (state) => ({ id: state, progress: checkProgress(check(state, { state })) }),
  );
  expect(orderChecks(rows).map((row) => row.id)).toEqual([
    "failed",
    "stopped",
    "running",
    "pending",
    "passed",
    "skipped",
  ]);
});

test("an attempt is stale once the head or base moved on", () => {
  const first = attempt(1);
  const rebased = attempt(2, { baseSha: NEW_BASE, decision: "running" });
  const moved = verdict([first, rebased]);
  expect(attemptStale(moved, first, HEAD)).toBe(true);
  expect(attemptStale(moved, rebased, HEAD)).toBe(false);
  expect(attemptStale(verdict([first]), first, NEW_HEAD)).toBe(true);
  expect(attemptStale(verdict([first]), first, HEAD.slice(0, 7))).toBe(false);
  expect(currentHead({ pr: { number: 1, url: "", head: NEW_HEAD } }, verdict([first]))).toBe(
    NEW_HEAD,
  );
  expect(currentHead({ pr: { number: 1, url: "", head: "feature/x" } }, verdict([first]))).toBe(
    HEAD,
  );
});

test("a failed check says which retry the policy still permits, or where the decision is", () => {
  const failing = check("test", { state: "failed" });
  const rejected = verdict([attempt(1, { decision: "rejected" })]);
  expect(failedCheckGuidance(rejected, failing, "")).toContain("round 1 of 3");
  expect(failedCheckGuidance({ ...rejected, attempt: 3 }, failing, "")).toBe(
    "Closeout used all 3 rounds.",
  );
  const blocked = verdict([attempt(1, { decision: "blocked" })]);
  expect(failedCheckGuidance(blocked, failing, "#bypass")).toContain("Your decision is below");
  const waiting = check("rule", {
    state: "failed",
    approval: { state: "waiting", questionId: "q", head: HEAD, by: null, reason: null, at: null },
  });
  expect(failedCheckGuidance(blocked, waiting, "#rule")).toBe(
    "Waiting for a decision on commit aaaaaaa.",
  );
});

test("risk, visual, rule and bypass decisions stay bound to their commits", () => {
  const approval = { questionId: null, head: HEAD, by: "Ada", reason: "flaky", at: null };
  const decisions = keptDecisions(
    {
      riskCarryOver: { head: NEW_HEAD, approvedHead: HEAD, changed: [], reason: "" },
      visualReviews: [
        {
          questionId: "v",
          checkId: "screens",
          round: 2,
          state: "accepted",
          evidenceIds: [],
          commit: HEAD,
          askedAt: "",
          answeredBy: "Lin",
          answeredAt: null,
          feedback: null,
        },
      ],
    },
    attempt(1, {
      checks: [
        check("rule-a", { state: "failed", approval: { ...approval, state: "approved" } }),
        check("rule-b", { state: "failed", approval: { ...approval, state: "bypassed" } }),
      ],
    }),
  );
  expect(decisions.map((decision) => decision.kind)).toEqual(["rule", "bypass", "risk", "visual"]);
  expect(decisions[0]!.text).toBe("Approved rule-a by Ada for commit aaaaaaa: flaky");
  expect(decisions[2]!.text).toBe("High-risk approval of aaaaaaa kept for bbbbbbb");
  expect(decisions[3]!.text).toContain("accepted by Lin for commit aaaaaaa");
});

test("the check list distinguishes every state, failed first, with attempts and guidance", () => {
  const v = verdict([
    attempt(1, {
      decision: "rejected",
      checks: [
        check("lint", { state: "passed", elapsedMs: 4_000 }),
        check("build", { state: "skipped" }),
        check("e2e", { state: "pending" }),
        check("unit", { state: "running" }),
        check("types", { state: "stopped" }),
        check("test", { state: "failed", detail: "1 failed", attempt: 2 }),
      ],
    }),
  ]);
  const html = issueViewChecks(v, emptyCloseoutView(), null, "2026-12-20T17:50:00.000Z", true);
  const order = [...html.matchAll(/data-check-progress="([a-z]+)"/g)].map((match) => match[1]);
  expect(order).toEqual(["failed", "inconclusive", "running", "pending", "passed", "skipped"]);
  expect(html).toContain("Attempt 1 of 3");
  expect(html).not.toContain("1 failed, 1 inconclusive, 1 passed");
  expect(html).not.toContain("data-check-attempt=");
  expect(html).toContain("attempt 2");
  expect(html).toContain("Paws sends the findings to the agent and checks again: round 1 of 3.");
  const stale = issueViewChecks(v, emptyCloseoutView(), null, "2026-12-20T17:50:00.000Z", true, {
    head: NEW_HEAD,
    evidence: [],
    decisionHref: "",
  });
  expect(stale.match(/Earlier revision/g)).toHaveLength(1);
  expect(stale).toContain('data-check-progress="failed"');
  expect(stale).not.toContain("Paws sends the findings");
});

test("the selected check shows only its own attempt's evidence", () => {
  const v = verdict([attempt(1, { checks: [check("screens", { kind: "evidence" })] })]);
  const evidence = (checkId: string, number: number, headCommit = HEAD) => ({
    id: `${checkId}-${number}-${headCommit.slice(0, 3)}`,
    itemId: "ENG-1",
    runId: "r",
    checkId,
    attempt: number,
    kind: "image" as const,
    mediaType: "image/png",
    displayName: `${checkId} ${number} ${headCommit.slice(0, 3)}`,
    sizeBytes: 1,
    headCommit,
    publishedAt: "",
    publisher: "",
  });
  const view = emptyCloseoutView();
  view.issueCheck = { "ENG-1\n1": "screens" };
  const html = issueViewChecks(v, view, null, "2026-12-20T17:50:00.000Z", true, {
    head: HEAD,
    evidence: [
      evidence("screens", 1),
      evidence("screens", 2),
      evidence("other", 1),
      evidence("screens", 1, NEW_HEAD),
    ],
    decisionHref: "",
  });
  expect(html).toContain("screens 1 aaa");
  expect(html).not.toContain("screens 2 aaa");
  expect(html).not.toContain("other 1 aaa");
  expect(html).not.toContain("screens 1 bbb");
});

type Data = ReturnType<typeof pageData>;

function page(id: string, change: (item: StatusItem, data: Data) => void): string {
  const data = pageData(fullStatusFixture(), { view: "issues", id });
  change(data.issue!.issue, data);
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    issueViewMode: "simple",
  }).content as string;
}

test("an issue in the merge queue says so once, in its status", () => {
  const html = page("ENG-101", (item, data) => {
    item.mergePhase = "queued";
    data.issue!.mergeQueue = data.issue!.mergeQueue.map((queued) => ({
      ...queued,
      waitingFor: "ahead",
    }));
    data.issue!.verdicts = [{ ...verdict([attempt(1)]), itemId: item.id }];
  });
  expect(html).toContain('data-means="waiting"');
  expect(html).not.toContain('id="issue-outcome"');
  expect(html).not.toMatch(/>Merge now<|>Request changes</);
});

function ciRound(fields: Partial<StatusCiRound> = {}): StatusCiRound {
  return {
    itemId: "ENG-1",
    runId: null,
    round: 1,
    head: HEAD,
    next: "agent",
    fix: 1,
    fixLimit: 3,
    recordedAt: "2026-12-20T17:10:00.000Z",
    checks: [
      {
        name: "unit",
        state: "failed",
        url: null,
        startedAt: null,
        completedAt: null,
        logTail: null,
        logSource: null,
      },
    ],
    ...fields,
  };
}

test("merge repairs show the affected files or failed check before the brief", () => {
  for (const reason of ["conflict", "ci"] as const) {
    const html = page("ENG-102", (item, data) => {
      data.issue!.statusParts.rounds = [{ cause: reason, round: 1, most: 3, outcome: null }];
      data.issue!.request = { description: "Export the report.", acceptanceCriteria: "" };
      if (reason === "conflict") {
        item.held = { reason: "overlap", blockers: ["ENG-8"], files: ["report.ts"] };
      } else {
        const round = ciRound({ itemId: item.id });
        round.checks[0]!.logTail = "expected <header>";
        data.issue!.ciRounds = [round];
      }
    });
    const marker = reason === "ci" ? "Fix 1 of 3" : "<code>report.ts</code>";
    expect(html).toContain(marker);
    expect(html.indexOf(marker)).toBeLessThan(html.indexOf("Export the report."));
    if (reason === "ci") {
      expect(html).toContain('<details class="github-ci-log"');
      expect(html).toContain("expected &lt;header&gt;");
    } else expect(html.match(/id="issue-outcome"/g)).toHaveLength(1);
  }
});

test("a merged issue renders no live controls", () => {
  const html = page("ENG-99", (item) => {
    Object.assign(item, shown("merged"));
    item.pr = { number: 474, url: "https://github.com/acme/platform/pull/474", mergeSha: HEAD };
  });
  expect(html).toContain('<div data-issue-slot="controls"></div>');
  expect(html).not.toContain('id="execution-controls"');
  expect(html).toContain('data-outcome="merged"');
  expect(html).toContain("Paws merged PR #474 into main");
  expect(html).toContain("Merge commit <code>aaaaaaa</code>");
});

test("the rail shows the pull request's commits", () => {
  const pr = pullRequestRailSection(
    {
      ...shown("merged"),
      branch: "eng-1/edit",
      pr: { number: 12, url: "https://github.com/acme/app/pull/12", mergeSha: NEW_HEAD },
    },
    verdict([attempt(1)]),
  );
  expect(pr).toContain("Pull request <a");
  expect(pr).toContain("<dt>Source</dt><dd><code>eng-1/edit</code></dd>");
  expect(pr).toContain("<dt>Merge commit</dt><dd><code>bbbbbbb</code></dd>");
  const open = pullRequestRailSection(
    {
      ...shown("delivery"),
      branch: null,
      pr: { number: 12, url: "https://github.com/acme/app/pull/12" },
    },
    verdict([attempt(1)]),
  );
  expect(open).toContain("<dt>Verified commit</dt><dd><code>aaaaaaa</code></dd>");
});

function openCheck(row: StatusCheck) {
  const view = emptyCloseoutView();
  view.issueCheck = { "ENG-1\n1": row.id };
  return issueViewChecks(
    verdict([attempt(1, { checks: [row] })]),
    view,
    null,
    "2026-12-20T17:50:00.000Z",
    true,
  );
}

test("review findings use the actual review, with no empty command terminal", () => {
  const review = check("security-review", {
    kind: "review",
    command: "",
    evidencePath: "report.json",
    findings: "P2 src/run.ts:14: Keep <state> alive.\nMore context\nP1 src/queue.ts:17: Retry",
  });
  const html = openCheck(review);
  expect(html).toContain("<code>src/run.ts:14</code>");
  expect(html).toContain("Keep &lt;state&gt; alive.\nMore context");
  expect(html).toContain("<code>src/queue.ts:17</code>");
  expect(html).toContain("kind=evidence");
  expect(html).not.toContain("check-terminal");
  expect(html).not.toContain("--independent");
  const output = openCheck({ ...review, stdout: "Review output" });
  expect(output).toContain("Review output");
  expect(output).not.toContain("--independent");
});

test("test failures and downloads appear once, with selection reasons on demand", () => {
  const html = openCheck(
    check("test", {
      state: "failed",
      detail: "command exited 1\nFailed tests (1):\n- unit.ts: retries: missing value",
      failedTests: {
        total: 1,
        shown: [{ name: "retries", file: "unit.ts", message: "missing value", kind: "failed" }],
      },
      testSelection: {
        selected: 214,
        base: BASE,
        head: HEAD,
        mode: "selected",
        reasons: ["Only direct tests"],
      },
      truncated: true,
      logPath: "test.log",
      evidencePath: "test.json",
      stderr: "error: check failed",
    }),
  );
  expect(html.match(/missing value/g)).toHaveLength(1);
  expect(html.match(/>Full log<\/a>/g)).toHaveLength(1);
  expect(html).toContain("kind=evidence");
  expect(html).toContain('<details class="test-selection"');
  expect(html).toContain("<li>Only direct tests</li>");
  expect(html).not.toContain('title="Only direct tests"');
});

test("running tests show activity until the runner reports a valid count", () => {
  const running = check("test", { state: "running", elapsedMs: 42000 });
  for (const liveTail of [undefined, "(pass) example", "9 of 3 tests complete"]) {
    const html = openCheck({ ...running, liveTail });
    expect(html).toContain('role="progressbar" aria-label="Running tests"');
    expect(html).not.toContain("check-counts");
  }
  const reported = openCheck({ ...running, liveTail: "2 of 8 tests complete" });
  expect(reported).toContain("25%");
  expect(reported).not.toContain("tests-running");
  expect(openCheck({ ...running, id: "lint" })).not.toContain("tests-running");
  expect(
    openCheck({ ...running, waiting: { kind: "line", line: "Waiting for capacity" } }),
  ).not.toContain("tests-running");
  expect(openCheck({ ...running, state: "passed" })).not.toContain("tests-running");
});

test("a new CI wait is separate from the recorded attempt's results", () => {
  const v = verdict([attempt(1)], {
    checks: [
      check("test", {
        state: "pending",
        waiting: {
          kind: "ci",
          check: "test",
          head: NEW_HEAD,
          runUrl: null,
          since: "2026-12-20T17:40:00.000Z",
        },
      }),
    ],
  });
  const html = issueViewChecks(v, emptyCloseoutView(), null, "2026-12-20T17:50:00.000Z", true);
  expect(html).toContain("Earlier revision <code>aaaaaaa</code>");
  expect(html).toContain("Waiting for CI on <code>bbbbbbb</code>");
  expect(html).toContain('data-check-progress="passed"');
});
