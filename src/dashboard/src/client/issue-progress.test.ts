import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type {
  ItemState,
  StatusCheck,
  StatusCiRound,
  StatusCloseoutAttempt,
  StatusItem,
  StatusItemEvent,
  StatusMergeEntry,
  StatusQuestion,
  StatusVerdict,
} from "../contract";
import { emptyCloseoutView } from "./closeout";
import {
  attemptStale,
  checkProgress,
  currentHead,
  failedCheckGuidance,
  keptDecisions,
  issueOutcome,
  mergeProgress,
  mergeRailSection,
  orderChecks,
  outcomeSection,
  pullRequestRailSection,
  type MergeProgressInput,
} from "./issue-progress";
import { issueViewChecks } from "./issue-view-checks";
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

function event(fields: Partial<StatusItemEvent>): StatusItemEvent {
  return {
    at: "2026-12-20T17:00:00.000Z",
    kind: "transition",
    from: "verifying",
    to: "merge_queue",
    event: "closeout_accepted",
    reason: null,
    actor: null,
    ...fields,
  };
}

function entry(fields: Partial<StatusMergeEntry> = {}): StatusMergeEntry {
  return {
    position: 2,
    itemId: "ENG-1",
    repository: "acme/app",
    enqueuedAt: "2026-12-20T17:00:00.000Z",
    acceptedAt: "2026-12-20T17:00:00.000Z",
    waitingFor: "ahead",
    detail: null,
    settings: { order: "queue", mainMoved: "ci", rule: null },
    steps: [],
    ...fields,
  };
}

function rail(steps: ReturnType<typeof mergeProgress>, blocked = false): string {
  return mergeRailSection(steps, { itemId: "ENG-1", blocked, open: () => true });
}

function input(
  item: Partial<MergeProgressInput["item"]>,
  fields: Partial<Omit<MergeProgressInput, "item">> = {},
): MergeProgressInput {
  return {
    item: {
      state: "merge_queue",
      pr: { number: 12, url: "https://github.com/acme/app/pull/12" },
      timeline: [],
      ...item,
    },
    verdict: verdict([attempt(1)]),
    entry: undefined,
    ciRounds: [],
    outcome: undefined,
    question: undefined,
    questionHref: "#issue-questions",
    ...fields,
  };
}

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

function question(fields: Partial<StatusQuestion> = {}): StatusQuestion {
  return {
    id: "q-1",
    itemId: "ENG-1",
    runId: null,
    title: "The branch still conflicts with main after 3 attempts.",
    body: "",
    context: "",
    kind: "decision",
    urgency: "blocking",
    options: [],
    recommendedOption: null,
    askedAt: "2026-12-20T17:20:00.000Z",
    claimedBy: null,
    links: [],
    answerable: true,
    ...fields,
  };
}

test("each check state reads as its own kind, and decisions keep their meaning", () => {
  const kinds = (["pending", "running", "passed", "failed", "skipped"] as const).map(
    (state) => checkProgress(check("x", { state }), false).kind,
  );
  expect(kinds).toEqual(["pending", "running", "passed", "failed", "skipped"]);
  for (const state of ["blocked", "exhausted", "stopped"] as const)
    expect(checkProgress(check("x", { state }), false)).toEqual({
      kind: "inconclusive",
      label: "Inconclusive",
    });
  expect(checkProgress(check("x", { state: "passed" }), true).kind).toBe("stale");
  expect(checkProgress(check("x", { state: "running" }), true).kind).toBe("running");
  const approval = { questionId: null, head: HEAD, by: "Ada", reason: null, at: null };
  expect(
    checkProgress(
      check("rule", { state: "failed", approval: { ...approval, state: "bypassed" } }),
      false,
    ),
  ).toEqual({ kind: "passed", label: "Bypassed" });
  expect(
    checkProgress(
      check("rule", { state: "failed", approval: { ...approval, state: "approved" } }),
      false,
    ).label,
  ).toBe("Approved");
});

test("failed checks come first, then inconclusive, running and pending", () => {
  const rows = (["passed", "pending", "running", "stopped", "failed", "skipped"] as const).map(
    (state) => ({ id: state, progress: checkProgress(check(state, { state }), false) }),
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

test("a passed Closeout shows the verified revision and the automatic next step", () => {
  const [verified] = mergeProgress(input({}, { entry: entry({ waitingFor: "ci" }) }));
  expect(verified).toMatchObject({ kind: "verified", state: "current" });
  expect(verified!.title).toBe("Closeout verified aaaaaaa");
  expect(verified!.detail).toBe("On base ccccccc. Paws waits for CI, then merges automatically.");
  const html = rail(mergeProgress(input({})));
  expect(html).not.toContain("<button");
  expect(html).not.toMatch(/Request changes/);
});

test("rechecking after main moved keeps the queue place", () => {
  const steps = mergeProgress(
    input(
      {
        state: "verifying",
        mergeQueue: {
          repository: "acme/app",
          position: 1,
          total: 2,
          ahead: null,
          rechecking: true,
        },
      },
      {
        verdict: verdict([attempt(1), attempt(2, { baseSha: NEW_BASE, decision: "running" })]),
      },
    ),
  );
  expect(steps.map((step) => step.kind)).toEqual(["verified", "rechecking"]);
  expect(steps[0]!.state).toBe("done");
  expect(steps[1]!.detail).toBe(
    "Closeout runs again because main moved to ddddddd. The item keeps its place in the queue.",
  );
});

test("CI repair reads as current, then done once Closeout accepted the fix, or failed", () => {
  const current = mergeProgress(
    input({ state: "running" }, { ciRounds: [ciRound()], verdict: verdict([attempt(1)]) }),
  ).find((step) => step.kind === "ci_repair");
  expect(current).toMatchObject({ state: "current", title: "CI repair: fix 1 of 3" });
  expect(current!.detail).toContain("unit failed on aaaaaaa");
  const repaired = mergeProgress(
    input({ timeline: [event({ at: "2026-12-20T17:30:00.000Z" })] }, { ciRounds: [ciRound()] }),
  ).find((step) => step.kind === "ci_repair");
  expect(repaired!.state).toBe("done");
  const stopped = mergeProgress(
    input({ state: "needs_human" }, { ciRounds: [ciRound({ next: "failed" })] }),
  ).find((step) => step.kind === "ci_repair");
  expect(stopped).toMatchObject({ state: "failed", title: "CI repair stopped" });
});

test("queue position, automatic rebase and conflict files appear only when the data has them", () => {
  expect(mergeProgress(input({})).map((step) => step.kind)).toEqual(["verified"]);
  const steps = mergeProgress(
    input(
      {
        mergeQueue: { repository: "acme/app", position: 2, total: 3, ahead: "ENG-0" },
        githubQueue: { position: 1, state: "AWAITING_CHECKS", line: "First in GitHub's queue." },
        timeline: [
          event({}),
          event({
            kind: "restart",
            from: "merge_queue",
            to: "queued",
            event: "restart",
            reason: "conflict",
          }),
          event({ at: "2026-12-20T17:40:00.000Z" }),
        ],
      },
      {
        entry: entry({
          waitingFor: "branch_update",
          steps: [{ name: "Rebase onto main", state: "run", detail: "a1c9e07 → main" }],
          after: { itemId: "ENG-0", files: ["src/a.ts"] },
        }),
      },
    ),
  );
  expect(steps.map((step) => step.kind)).toEqual(["verified", "queue", "rebase", "conflict"]);
  expect(steps[1]).toMatchObject({
    state: "waiting",
    title: "Queue position 2 of 3",
    detail: "acme/app · ENG-0 merges first. First in GitHub's queue.",
  });
  expect(steps[2]).toMatchObject({ state: "current", detail: "Rebase onto main: a1c9e07 → main." });
  expect(steps[3]).toMatchObject({
    state: "done",
    title: "Conflict recovery: attempt 1",
    files: ["src/a.ts"],
  });
});

test("an active conflict fix is current, and an escalation offers the existing reply path", () => {
  const restart = event({
    kind: "restart",
    from: "merge_queue",
    to: "queued",
    event: "restart",
    reason: "conflict",
  });
  const active = mergeProgress(input({ state: "running", timeline: [restart] }));
  expect(active.find((step) => step.kind === "conflict")!.state).toBe("current");
  const asked = mergeProgress(
    input(
      { state: "awaiting_input", timeline: [restart, restart, restart] },
      { question: question(), questionHref: "#issue-questions" },
    ),
  );
  const escalation = asked.find((step) => step.kind === "escalation")!;
  expect(escalation).toMatchObject({ state: "failed", reply: "#issue-questions" });
  const html = rail(asked);
  expect(html).toContain('<a class="issue-text-action" href="#issue-questions">Reply</a>');
  expect(html).not.toContain("<button");
  expect(html).not.toContain("<form");
});

test("a merged item shows its pull request, SHA and time and no live step", () => {
  const steps = mergeProgress(
    input(
      {
        state: "merged",
        pr: {
          number: 12,
          url: "https://github.com/acme/app/pull/12",
          mergeSha: "eeeeeee5555555",
          mergedAt: "2026-12-20T18:05:00.000Z",
        },
        mergeQueue: { repository: "acme/app", position: 1, total: 1, ahead: null },
      },
      { entry: entry({ steps: [{ name: "Rebase onto main", state: "run", detail: null }] }) },
    ),
  );
  expect(steps.map((step) => [step.kind, step.state])).toEqual([
    ["verified", "done"],
    ["merged", "done"],
  ]);
  expect(steps[1]).toMatchObject({
    title: "Merged PR #12",
    detail: "Squashed as eeeeeee at 18:05 UTC",
  });
  const html = rail(steps);
  expect(html).toContain('href="https://github.com/acme/app/pull/12" data-pr-link');
  expect(html).not.toContain('aria-current="step"');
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
  expect(stale).toContain('data-check-progress="stale"');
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

test("the issue page states the verified revision in the outcome and keeps PR and tracker links apart", () => {
  const html = page("ENG-101", (item, data) => {
    item.mergePhase = "queued";
    data.issue!.mergeQueue = data.issue!.mergeQueue.map((queued) => ({
      ...queued,
      waitingFor: "ahead",
    }));
    data.issue!.verdicts = [{ ...verdict([attempt(1)]), itemId: item.id }];
  });
  expect(html).toContain('data-outcome="ready"');
  expect(html).toContain("Closeout passed. Paws is adding PR #479 to the merge queue.");
  expect(html).toContain("All 1 check passed on <code>aaaaaaa</code>.");
  expect(html).toContain('data-phase="merge"');
  const outcome = html.slice(html.indexOf('id="issue-outcome"'));
  expect(outcome.slice(0, outcome.indexOf("</section>"))).not.toContain("linear.app");
  expect(html).not.toMatch(/>Merge now<|>Request changes</);
});

test("merge repairs show the affected files or failed check before the brief", () => {
  for (const reason of ["conflict", "ci"]) {
    const html = page("ENG-102", (item, data) => {
      item.timeline = [
        event({ kind: "restart", event: "restart", from: "merge_queue", to: "running", reason }),
      ];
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
    item.state = "merged" as ItemState;
    item.pr = { number: 474, url: "https://github.com/acme/platform/pull/474", mergeSha: HEAD };
  });
  expect(html).toContain('<div data-issue-slot="controls"></div>');
  expect(html).not.toContain('id="execution-controls"');
  expect(html).toContain('data-outcome="merged"');
  expect(html).toContain("Paws merged PR #474 into main");
  expect(html).toContain("Merge commit <code>aaaaaaa</code>");
});

const MERGED_AT = "2026-12-20T21:42:00.000Z";

test("each outcome states its result, summary, evidence and queue as the mock does", () => {
  const steps = (fields: Partial<MergeProgressInput["item"]>, extra = {}) =>
    mergeProgress(input(fields, extra));
  const outcome = (
    fields: Partial<MergeProgressInput["item"]>,
    extra: Partial<Omit<MergeProgressInput, "item">> = {},
  ) =>
    issueOutcome({
      item: { id: "ENG-1", title: "Edit a passage", ...input(fields).item },
      verdict: verdict([attempt(1, { checks: [check("lint"), check("test")] })]),
      entry: extra.entry,
      steps: steps(fields, extra),
      outcome: undefined,
    });
  expect(outcome({})).toMatchObject({
    kind: "ready",
    glyph: "merged",
    title: "Closeout passed. Paws is adding PR #12 to the merge queue.",
    summary:
      "All 2 checks passed on <code>aaaaaaa</code>. Paws will merge automatically when the branch reaches the front and checks pass.",
  });
  const queued = outcome({
    mergeQueue: { repository: "acme/app", position: 2, total: 3, ahead: "ENG-0" },
  })!;
  expect(queued).toMatchObject({
    kind: "queue",
    glyph: "merge_queue",
    title: "Second in line for main",
    summary: "Paws will merge <code>#12</code> automatically after <code>ENG-0</code> merges.",
  });
  const doc = new Window().document;
  doc.body.innerHTML = outcomeSection(queued);
  expect(doc.querySelector("h2")?.textContent).toBe("Second in line for main");
  expect(
    [...doc.querySelectorAll(".issue-outcome-row")].map((row) => row.textContent?.trim()),
  ).toEqual(["1ENG-0Merges first", "2#12 Edit a passageThis issue"]);
  const restart = event({
    kind: "restart",
    from: "merge_queue",
    to: "queued",
    event: "restart",
    reason: "conflict",
  });
  const conflict = outcome({
    state: "running",
    timeline: [restart],
    held: { reason: "overlap", blockers: ["ENG-0"], files: ["notebook.ts"] },
  });
  expect(conflict).toMatchObject({
    kind: "conflict",
    glyph: "needs_human",
    title: "Auto-merge paused for one conflicting file",
    summary:
      "The agent is rebasing <code>#12</code> onto <code>main</code> and resolving the conflict.",
  });
  expect(conflict!.queue).toContain("<code>notebook.ts</code>");
  const merged = outcome({
    state: "merged",
    pr: {
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      mergeSha: NEW_HEAD,
      mergedAt: MERGED_AT,
    },
  })!;
  expect(merged).toMatchObject({
    kind: "merged",
    title: "Paws merged PR #12 into main at 21:42 UTC",
    evidence:
      "Merge commit <code>bbbbbbb</code> includes the verified changes from <code>aaaaaaa</code>.",
  });
  expect(
    outcome(
      { state: "awaiting_input", timeline: [restart, restart, restart] },
      { question: question(), questionHref: "#issue-questions" },
    ),
  ).toBeNull();
  expect(outcome({ state: "running" })).toBeNull();
});

test("the rail lists the merge steps, a blocked merge and the pull request's commits", () => {
  const blocked = rail([], true);
  expect(blocked).toContain('<h2 id="issue-merge-progress-heading">Merge</h2>');
  expect(blocked).toContain('<span class="issue-fold-label">Merge</span><small>Blocked</small>');
  const pr = pullRequestRailSection(
    {
      state: "merged",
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
      state: "merge_queue",
      branch: null,
      pr: { number: 12, url: "https://github.com/acme/app/pull/12" },
    },
    verdict([attempt(1)]),
  );
  expect(open).toContain("<dt>Verified commit</dt><dd><code>aaaaaaa</code></dd>");
});

test("the rail's conflict fold reads Conflict check, with a rebasing row while the agent fixes it", () => {
  const restart = event({
    kind: "restart",
    from: "merge_queue",
    to: "queued",
    event: "restart",
    reason: "conflict",
  });
  const held = { reason: "overlap" as const, blockers: ["ENG-0"], files: ["notebook.ts"] };
  const doc = new Window().document;
  doc.body.innerHTML = rail(mergeProgress(input({ state: "running", timeline: [restart], held })));
  expect(doc.querySelector("summary .issue-fold-label")?.textContent).toBe("Conflict check");
  expect(doc.querySelector("summary small")?.textContent).toBe("1 file");
  expect(doc.querySelector('[data-progress-step="rebase"]')?.textContent).toBe(
    "Rebasing onto main",
  );
  doc.body.innerHTML = rail(
    mergeProgress(input({ state: "merge_queue", timeline: [restart, restart, event({})], held })),
  );
  expect(doc.querySelector("summary small")?.textContent).toBe("1 file · attempt 2");
  expect(doc.querySelector('[data-progress-step="rebase"]')).toBeNull();
});
