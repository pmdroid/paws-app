// The issue page's decisions, questions and failures, one screen per mock scenario.
import type { Page } from "@playwright/test";
import type {
  StatusLinkAsk,
  StatusQuestion,
  StatusSpendAsk,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

const ITEM = "ENG-103";
const ASKED_AT = "2026-10-09T22:01:00.000Z";
const HEAD = "7f65200aa1b2c3d4e5f60718293a4b5c6d7e8f90";

/** The fixture with `questions` as the only open questions, all on ENG-103. */
function withQuestions(questions: (Partial<StatusQuestion> & { id: string; title: string })[]) {
  const full = fullStatusFixture();
  full.questions = questions.map((patch) => ({
    itemId: ITEM,
    runId: "r-103",
    body: "",
    context: "",
    kind: "decision",
    urgency: "blocking",
    options: [],
    recommendedOption: null,
    askedAt: ASKED_AT,
    claimedBy: null,
    links: [],
    answerable: true,
    ...patch,
  }));
  return full;
}

/** One open link ask on ENG-103, the decision the page shows in its decision block. */
function withAsk(id: string, linkAsk: StatusLinkAsk): FullStatus {
  return withQuestions([{ id, title: linkAsk.title, answerable: false, linkAsk }]);
}

function spendAsk(id: string, spend: StatusSpendAsk): FullStatus {
  return withAsk(id, {
    kind: "spend",
    head: HEAD,
    title: "This item reached a limit.",
    detail: `Agent spend so far is $${spend.spentUsd.toFixed(2)} across ${spend.runs} run.`,
    link: `https://paws.example.com/dashboard/issues/${ITEM}#spend-budget`,
    spend,
  });
}

/** A blocked Closeout verdict on ENG-103, as when a failed check waits for a decision. */
function blocked(full: FullStatus): FullStatus {
  const verdict = full.verdicts[0]!;
  full.verdicts.push({
    ...verdict,
    itemId: ITEM,
    runId: undefined,
    headSha: HEAD,
    decision: "blocked",
    attempts: undefined,
  });
  return full;
}

function bypassAsk(id: string, check: string, finding: string, passed: string[]): FullStatus {
  return blocked(
    withAsk(id, {
      kind: "bypass",
      head: HEAD,
      title: `Closeout needs your decision on ${HEAD.slice(0, 7)}.`,
      detail: `${check} failed. ${passed.length} other checks passed.`,
      link: `https://paws.example.com/dashboard/issues/${ITEM}#closeout`,
      bypass: {
        policyDigest: "sha256:0eadf4c9d2e1",
        passed,
        checks: [{ id: check, kind: "command", state: "failed", attempt: 1, finding }],
      },
    }),
  );
}

const SCENARIOS: Record<string, { full: FullStatus; ready: string }> = {
  questions: {
    full: withQuestions([
      {
        id: "Q-51",
        title: "Should “Note” match “note”?",
        body: "These rules determine which passages match.",
        options: ["Match case exactly", "Ignore case"],
      },
      {
        id: "Q-52",
        title: "How should the agent handle extra spaces in a passage?",
        options: ["Require identical spacing", "Allow different spacing"],
      },
    ]),
    ready: "[data-question-group]",
  },
  input: {
    full: withQuestions([
      {
        id: "Q-53",
        title: "Should a match be case-sensitive?",
        body: "The agent is waiting for your answer. For example, should “Note” also match “note”?",
      },
    ]),
    ready: "[data-question-answer]",
  },
  help: {
    full: withQuestions([
      {
        id: "Q-54",
        title: "Should editing be allowed on read-only entries?",
        body: "The agent tried three times to rebase the pull request. The new permission check on main overlaps with the edit action. Auto-merge is paused until you reply.",
      },
    ]),
    ready: "[data-question-answer]",
  },
  turns: {
    full: spendAsk("Q-55", {
      spentUsd: 18.4,
      budgetUsd: 25,
      stepUsd: 5,
      runs: 1,
      split: true,
      turns: { count: 20, limit: 20, step: 5 },
      underBudget: true,
    }),
    ready: "#spend-budget",
  },
  spend: {
    full: spendAsk("Q-56", { spentUsd: 25, budgetUsd: 25, stepUsd: 5, runs: 1, split: true }),
    ready: "#spend-budget",
  },
  both: {
    full: spendAsk("Q-57", {
      spentUsd: 25,
      budgetUsd: 25,
      stepUsd: 5,
      runs: 1,
      split: true,
      turns: { count: 20, limit: 20, step: 5 },
    }),
    ready: "#spend-budget",
  },
  rounds: {
    full: withAsk("Q-58", {
      kind: "rounds",
      head: HEAD,
      title: `Review rounds ran out on ${HEAD.slice(0, 7)}.`,
      detail:
        "Two findings remain open after four independent reviews. Allow another four rounds or ask the agent to rethink how it locates the passage.",
      link: `https://paws.example.com/dashboard/issues/${ITEM}#review-rounds`,
      rounds: {
        rounds: ["1a2b3c4d5e", "2b3c4d5e6f", "3c4d5e6f70", HEAD].map((head, round) => ({
          head,
          findings: [3, 3, 2, 2][round]!,
        })),
        open: [
          { severity: "P1", location: "src/notebook.ts:84", bugClass: "overlapping match" },
          { severity: "P2", location: "src/notebook.ts:131", bugClass: "overlapping match" },
        ],
        bugClass: "overlapping match",
        limit: 4,
        split: true,
      },
    }),
    ready: "#review-rounds",
  },
  failed: {
    full: bypassAsk(
      "Q-59",
      "test",
      "FAIL  notebook.integration.test.ts:84\n  preserves line endings outside the edited passage\n  Expected CRLF, received LF\n\n67 passed, 1 failed   ·   exit code 1",
      ["install", "lint", "independent-review"],
    ),
    ready: "[data-bypass]",
  },
  error: {
    full: bypassAsk(
      "Q-60",
      "notebook-tests",
      "✕ Rejects duplicate matches\nExpected 0 edits, received 2",
      ["install", "lint"],
    ),
    ready: "[data-bypass]",
  },
};

/** Switches to Detailed the way a person does. */
async function detailed(page: Page): Promise<void> {
  await showIssueView(page, "detailed");
}

const SIMPLE = new Set(["questions", "turns", "failed"]);

export default Object.entries(SCENARIOS).flatMap(([scenario, { full, ready }]) => {
  const base = { path: `/issues/${ITEM}`, api: statusApi(full), widths: [1440, 390], ready };
  return [
    ...(SIMPLE.has(scenario)
      ? [
          {
            ...base,
            name: `issue-decision-${scenario}-simple`,
            ...(scenario === "questions" ? { act: debugStyles } : {}),
          },
        ]
      : []),
    { ...base, name: `issue-decision-${scenario}-detailed`, act: detailed },
  ];
}) satisfies Screen[];

// DEBUG: prints the questions form's computed layout and the rules that match it.
const DEBUG_SELECTORS = [
  "#questions fieldset",
  "#questions fieldset label",
  "#questions fieldset input",
  ".issue-ask-box",
  ".issue-ask-box textarea",
  "[data-issue-slot=next]",
];
const DEBUG_SCRIPT = `(() => {
  const rules = [];
  const walk = (list) => { for (const rule of Array.from(list)) { if (rule.selectorText) rules.push(rule); if (rule.cssRules) walk(rule.cssRules); } };
  for (const sheet of Array.from(document.styleSheets)) walk(sheet.cssRules);
  return ${JSON.stringify(DEBUG_SELECTORS)}.map((selector) => {
    const el = document.querySelector(selector);
    if (!el) return selector + ": missing";
    const cs = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    const matched = rules.filter((rule) => { try { return el.matches(rule.selectorText); } catch { return false; } }).map((rule) => rule.cssText.slice(0, 160));
    return selector + ": display=" + cs.display + " width=" + cs.width + " height=" + cs.height + " margin=" + cs.margin + " minh=" + cs.minHeight + " font=" + cs.font + " box=" + Math.round(box.width) + "x" + Math.round(box.height) + "\\n  " + matched.join("\\n  ");
  }).join("\\n");
})()`;
export async function debugStyles(page: Page): Promise<void> {
  console.log(`DEBUG-DECISION\n${String(await page.evaluate(DEBUG_SCRIPT))}`);
}
