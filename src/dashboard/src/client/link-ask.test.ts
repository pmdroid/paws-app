import { openedView, fullStatusFixture, pageData, type FullStatus } from "../../test/fixtures";
import { expect, test } from "bun:test";
import { render, type RenderModel } from "./render";

function withLinkAsk(): FullStatus {
  const snapshot = fullStatusFixture();
  snapshot.questions[0]!.linkAsk = {
    kind: "bypass",
    head: "7f65200aa1",
    title: "Closeout needs your decision on 7f65200.",
    detail: "independent-review failed (P1, docs/smoke-test.md). 7 other checks passed.",
    link: "https://paws.example/status/issues/ENG-103#closeout",
  };
  return snapshot;
}

function model(
  patch: Omit<Partial<RenderModel>, "snapshot"> & { snapshot?: FullStatus } = {},
): RenderModel {
  const { snapshot = withLinkAsk(), route = { view: "overview" }, ...rest } = patch;
  return {
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...rest,
    ...pageData(snapshot, route),
  };
}

test("Needs you shows a link ask with its kind's button, linking to the card", () => {
  const html = render(model({})).content;
  expect(html).toContain('href="/issues/ENG-103#closeout"');
  expect(html).toContain('aria-label="Review bypass: ENG-103">Review</a>');
  expect(html).toContain("independent-review failed (P1, docs/smoke-test.md).");
  expect(html).not.toContain('href="/questions/Q-41"');
});

test("the item page shows the card with a decision form and no Linear answer", () => {
  const html = render(model({ route: { view: "issues", id: "ENG-103" } })).content;
  expect(html).toContain('id="closeout"');
  expect(html).toContain('data-link-ask="Q-41"');
  expect(html).toContain('value="approve"');
  expect(html).toContain('value="changes"');
  expect(html).toContain("7f65200");
  expect(html).toContain("A reply on the issue only sends the agent guidance.");
});

test("work with no Linear issue names the starter and admins and no Linear reply", () => {
  const snapshot = withLinkAsk();
  const item = snapshot.items.find((entry) => entry.id === "ENG-103")!;
  delete item.session;
  item.links = item.links.filter((link) => !new URL(link.href).hostname.endsWith("linear.app"));
  const html = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(html).toContain('data-link-ask="Q-41"');
  expect(html).toContain("Only the person who started this work or a workspace admin can decide.");
  expect(html).not.toContain("A reply on the issue");
});

test("a question kind is answered in words, not approved", () => {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk!.kind = "question";
  const page = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(page).toContain('value="answer"');
  expect(page).not.toContain('value="approve"');
  expect(render(model({ snapshot })).content).toContain('href="/issues/ENG-103#question"');
});

function withBypass() {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk!.bypass = {
    policyDigest: "sha256:0eadf4c9d2e1",
    passed: ["install", "lint", "test"],
    checks: [
      {
        id: "independent-review",
        kind: "review",
        state: "failed",
        attempt: 1,
        finding:
          "docs/smoke-test.md: Recorded runs\nThe required live smoke runs remain incomplete.",
      },
    ],
  };
  return snapshot;
}

test("the bypass card replaces the blocking banner and preselects a single failed check", () => {
  const snapshot = withBypass();
  snapshot.verdicts.push({
    ...snapshot.verdicts[0]!,
    itemId: "ENG-103",
    runId: undefined,
    decision: "blocked",
    attempts: undefined,
  });
  const html = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(html.indexOf('id="closeout"')).toBeLessThan(html.indexOf('id="issue-closeout"'));
  expect(html).toMatch(/href="#closeout">Review decision<\/a>/);
  expect(html).toContain("Closeout decision");
  expect(html).not.toContain('class="issue-blocking"');
  expect(html).not.toContain("Closeout needs your help");
  expect(html).not.toContain("A decision is waiting below.");
  expect(html).toContain('id="closeout"');
  expect(html).toContain('data-bypass="7f65200aa1"');
  expect(html).toContain('type="hidden" name="check" value="independent-review"');
  expect(html).toContain("failed · attempt 1");
  expect(html).toContain(
    '<details class="issue-failure" id="bypass-log-Q-41-independent-review" open><summary><span class="mono">independent-review</span><small class="end">failed · attempt 1</small></summary><pre>',
  );
  expect(html).toContain("The required live smoke runs remain incomplete.");
  expect(html).not.toContain("Show full log");
  expect(html).toContain("Why bypass independent-review?");
  expect(html).toContain("Saved with your name in Audit history and the pull request body.");
  expect(html).toContain("Bypass and re-verify");
  expect(html).toContain("Guidance for the agent");
  expect(html).toContain('data-link-ask-stop="ENG-103"');
  expect(html).toContain('title="install, lint, test">3 other checks passed');
  expect(html).toContain("sha256:0eadf4c</span> only. A new commit runs every check again.");
  expect(html).toContain("A reply on the issue only sends the agent guidance.");
});

test("several failed checks start unselected and share one reason", () => {
  const snapshot = withBypass();
  const bypass = snapshot.questions[0]!.linkAsk!.bypass!;
  bypass.checks.push({ id: "test", kind: "command", state: "exhausted", attempt: 3, finding: "" });
  const html = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(html).toContain("2 failed checks");
  expect(html).toContain('name="check" value="test">');
  expect(html).toContain('name="check" value="independent-review">');
  expect(html).toContain('value="approve" disabled="">Bypass and re-verify');
  expect(html.match(/<textarea[^>]*name="reason"/g)).toHaveLength(1);
});

function withRounds() {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk = {
    kind: "rounds",
    head: "4b317d5aa1",
    title: "Review rounds ran out on 4b317d5.",
    detail:
      'The independent review failed 4 rounds and 2 findings are still open. The class of bug that keeps coming back is "unchecked null" (1 of 2 open findings). Rethink the approach, keep going, or stop.',
    link: "https://paws.example/status/issues/ENG-103#review-rounds",
    rounds: {
      rounds: [
        { head: "1111111aaa", findings: 3 },
        { head: "4b317d5aa1", findings: 2 },
      ],
      open: [
        { severity: "P1", location: "src/auth/session.ts:42", bugClass: "unchecked null" },
        { severity: "P2", location: "src/auth/token.ts:9", bugClass: "missing await" },
      ],
      bugClass: "unchecked null",
      limit: 4,
    },
  };
  return snapshot;
}

function withRisk() {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk = {
    kind: "risk",
    head: "7f65200aa1",
    title: "High-risk changes in 7f65200 need your approval.",
    detail: "High-risk paths changed: `src/auth/session.ts`.",
    link: "https://paws.example/status/issues/ENG-103#risk",
    risk: {
      paths: ["src/auth/session.ts"],
      summary: "Closeout accepted 7f65200: 8 checks passed.",
      findings: [{ id: "independent-review", finding: "P3: the old token stays valid 60s." }],
    },
  };
  return snapshot;
}

test("Needs you shows a rounds ask with Answer question, linking to the rounds card", () => {
  const html = render(model({ snapshot: withRounds() })).content;
  expect(html).toContain('href="/issues/ENG-103#review-rounds"');
  expect(html).toMatch(
    /aria-label="Answer question: ENG-103" data-overview-answer(?:="")?>Answer<svg/,
  );
  expect(html).toContain("2 review rounds failed · 2 open findings");
  expect(html).not.toContain("unchecked null");
});

test("Overview uses the review count, including singular forms, and falls back to the title", () => {
  const snapshot = withRounds();
  const ask = snapshot.questions[0]!.linkAsk!;
  ask.rounds!.rounds.length = 1;
  ask.rounds!.open.length = 1;
  expect(render(model({ snapshot })).content).toContain("1 review round failed · 1 open finding");
  delete ask.rounds;
  const html = render(model({ snapshot })).content;
  expect(html).toContain(ask.title);
  expect(html).not.toContain("unchecked null");
});

test("the item page shows each round, the open findings and the three choices", () => {
  const page = render(
    model({ snapshot: withRounds(), route: { view: "issues", id: "ENG-103" } }),
  ).content;
  expect(page).toContain('id="review-rounds"');
  expect(page).toContain("Round 1    1111111    3 findings");
  expect(page).toContain("Round 2    4b317d5    2 findings");
  expect(page).toContain("1. P1 src/auth/session.ts:42: unchecked null");
  expect(page).toContain('value="rethink"');
  expect(page).toContain('value="continue"');
  expect(page).toContain('value="stop"');
  expect(page).not.toContain('value="approve"');
  expect(page).toContain("Allow 4 more rounds lets the agent keep fixing the open findings.");
  expect(page).toContain("A reply on the issue counts as Rethink the approach");
});

function withSpend(head: string, split: boolean, stepUsd = 60) {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk = {
    kind: "spend",
    head,
    title: "This item reached its agent spend budget.",
    detail: "Agent spend so far is $61.50 across 2 runs.",
    link: "https://paws.example/dashboard/issues/ENG-103#spend-budget",
    spend: { spentUsd: 61.5, budgetUsd: 60, stepUsd, runs: 2, split },
  };
  return snapshot;
}

test("Needs you links a spend ask to the spend card", () => {
  const html = render(model({ snapshot: withSpend("", false) })).content;
  expect(html).toContain('href="/issues/ENG-103#spend-budget"');
});

test("the spend card offers Keep going with the step, Split when available, and Stop", () => {
  const issue = { view: "issues", id: "ENG-103" } as const;
  const page = render(model({ snapshot: withSpend("4b317d5aa1", true), route: issue })).content;
  expect(page).toContain('id="spend-budget"');
  expect(page).toContain("Agent spend budget");
  expect(page).toContain("Adding $60 raises the limit to $120 for this issue.");
  expect(page).toContain('value="continue">Keep going (+$60)</button>');
  expect(page).toContain('value="split">Split the issue</button>');
  expect(page).toContain('value="stop">Stop</button>');
  expect(page).not.toContain('value="rethink"');
  expect(page).toContain('Commit <span class="mono">4b317d5</span>.');
  const empty = render(model({ snapshot: withSpend("", false, 12.5), route: issue })).content;
  expect(empty).toContain('value="continue">Keep going (+$12.50)</button>');
  expect(empty).not.toContain('value="split"');
  expect(empty).not.toContain("Commit <span");
});

test("Needs you shows a high-risk item with a Review risk button", () => {
  const html = render(model({ snapshot: withRisk() })).content;
  expect(html).toContain('href="/issues/ENG-103#risk"');
  expect(html).toContain('aria-label="Review risk: ENG-103">Review</a>');
});

test("the Risk card shows the paths, Closeout and findings, and three decisions", () => {
  const html = render(
    model({ snapshot: withRisk(), route: { view: "issues", id: "ENG-103" } }),
  ).content;
  expect(html).toContain('id="risk"');
  expect(html).toContain("src/auth/session.ts");
  expect(html).toContain("Closeout accepted 7f65200: 8 checks passed.");
  expect(html).toContain("P3: the old token stays valid 60s.");
  expect(html).toContain('value="approve"');
  expect(html).toContain("Approve 7f65200</button>");
  expect(html).toContain('value="changes"');
  expect(html).toContain('value="stop"');
  expect(html).toContain("The pull request stays open.");
  expect(html).toContain("never approves");
});

test("an ask after an approval lists the fix's high-risk paths since the approved head", () => {
  const snapshot = withRisk();
  snapshot.questions[0]!.linkAsk!.risk!.since = "4b317d5cc2";
  const html = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(html).toContain(
    'High-risk paths the fix changed since the approved <span class="mono">4b317d5</span>:',
  );
  expect(html).toContain("<li>src/auth/session.ts</li>");
});

test("the Risk card shows an approval a fix carried over, with the approved head", () => {
  const snapshot = withLinkAsk();
  snapshot.questions = snapshot.questions.filter((question) => question.itemId !== "ENG-103");
  const item = snapshot.items.find((entry) => entry.id === "ENG-103")!;
  item.riskCarryOver = {
    head: "9c1d2e3ff0",
    approvedHead: "4b317d5cc2",
    changed: ["test/x.test.ts"],
    reason: "The approval of 4b317d5 carried over.",
  };
  const html = render(model({ snapshot, route: { view: "issues", id: "ENG-103" } })).content;
  expect(html).toContain('id="risk-carry-over"');
  expect(html).toContain(
    'The approval of <span class="mono">4b317d5</span> carried over to <span class="mono">9c1d2e3</span>: none of the files the fix changed since then is a high-risk path.',
  );
  expect(html).toContain("<li>test/x.test.ts</li>");
  const asking = withRisk();
  asking.items.find((entry) => entry.id === "ENG-103")!.riskCarryOver = item.riskCarryOver;
  expect(
    render(model({ snapshot: asking, route: { view: "issues", id: "ENG-103" } })).content,
  ).not.toContain('id="risk-carry-over"');
});

function withRule(): FullStatus {
  const snapshot = withLinkAsk();
  snapshot.questions[0]!.linkAsk = {
    kind: "rule",
    head: "7f65200aa1",
    title: "A rule broke on 7f65200 and needs your decision.",
    detail:
      "Rule api-contract broke: No removed field or route. Finding: probe exited 1; P1 finding.",
    link: "https://paws.example/status/issues/ENG-103#rule",
    bypass: {
      policyDigest: "sha256:0eadf4c1234",
      passed: ["lint"],
      checks: [
        {
          id: "api-contract",
          kind: "rule",
          state: "failed",
          attempt: 1,
          finding: "removed field Task.title",
        },
      ],
    },
  };
  return snapshot;
}

test("Needs you shows a rule ask with Review rule, linking to the rule card", () => {
  const html = render(model({ snapshot: withRule() })).content;
  expect(html).toContain('href="/issues/ENG-103#rule"');
  expect(html).toContain('aria-label="Review rule: ENG-103">Review</a>');
});

test("the rule card shows the finding, a reason field, Approve and Send back", () => {
  const html = render(
    model({ snapshot: withRule(), route: { view: "issues", id: "ENG-103" } }),
  ).content;
  expect(html).toContain('id="rule"');
  expect(html).toContain("Rule break");
  expect(html).toContain("<b>api-contract</b>");
  expect(html).toContain("removed field Task.title");
  expect(html).toContain("Reason: why the rule may break, or what the agent should change");
  expect(html).toContain('value="approve"');
  expect(html).toContain(">Approve</button>");
  expect(html).toContain('value="changes"');
  expect(html).toContain(">Send back</button>");
  expect(html).toContain("sha256:0eadf4c");
  expect(html).toContain(
    "A reply on the issue sends the finding back to the agent and never approves the break.",
  );
  expect(html).not.toContain('data-bypass="');
});
