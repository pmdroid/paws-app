import type { Page } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusLinkAsk,
  StatusQuestion,
  StatusSpendAsk,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { showIssueView, statusApi, type Screen } from "./screen";

const ITEM = "ENG-103";
const ASKED_AT = "2026-10-09T22:01:00.000Z";
const HEAD = "7f65200aa1b2c3d4e5f60718293a4b5c6d7e8f90";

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

function reviewRounds(): FullStatus {
  const full = withAsk("Q-58", {
    kind: "rounds",
    head: HEAD,
    title: "Two rounds found new issues with signed links.",
    detail: "The reviewer found new issues with the expiry check in both rounds.",
    link: `https://paws.example.com/dashboard/issues/${ITEM}#review-rounds`,
    rounds: {
      rounds: [
        { head: "1a2b3c4d5e", findings: 4, lines: 184, files: 4 },
        { head: HEAD, findings: 3, lines: 217, files: 5 },
      ],
      open: [
        {
          severity: "P1",
          location: "src/delivery/signed-url.ts:42",
          bugClass: "unclassified",
          sentence: "A cached URL can outlive the user's session.",
        },
        {
          severity: "P2",
          location: "src/delivery/cache.ts:17",
          bugClass: "unclassified",
          sentence: "Wait until the cache entry exists before checking expiry.",
        },
        {
          severity: "P2",
          location: "src/delivery/clock.ts:62",
          bugClass: "unclassified",
          sentence: "Use the same clock in the signer and cache.",
        },
      ],
      bugClass: null,
      limit: 1,
    },
  });
  const item = full.items.find((entry) => entry.id === ITEM)!;
  item.timeline = [
    {
      at: "2026-10-09T21:35:00.000Z",
      kind: "restart",
      from: "verifying",
      to: "queued",
      event: "restart",
      reason: "findings",
      actor: null,
    },
    {
      at: ASKED_AT,
      kind: "ask",
      from: "verifying",
      to: "awaiting_input",
      event: "blocking_question",
      reason: "link:rounds",
      actor: null,
    },
  ];
  const run = full.runs.find((r) => r.id === "r-103")!;
  run.summary = "Waiting for a decision on signed link expiry.";
  run.activity = [
    {
      at: "2026-10-09T21:20:00.000Z",
      kind: "thought",
      text: "I'll check when the signed URL expires and how the cache handles sign-out.",
    },
    {
      at: "2026-10-09T21:45:00.000Z",
      kind: "thought",
      text: "The tests pass, but the reviewer found a case where a cached link can outlive a session.",
    },
    {
      at: ASKED_AT,
      kind: "thought",
      text: "I paused after two reviews. Three findings remain open, including a high-priority issue.",
    },
  ];
  return full;
}

const SCENARIOS: Record<string, { full: FullStatus; ready: string }> = {
  export: {
    full: withQuestions([
      {
        id: "Q-62",
        title:
          "Should existing download links stop working when someone signs out? New links expire at sign-out. Older links can still be used for up to an hour.",
        body: "",
        context:
          "Revoking every link now also interrupts downloads already in progress. Keeping the old links would give people time to finish their downloads.",
        options: ["Revoke all links at sign-out", "Let existing links expire"],
        recommendedOption: 0,
      },
    ]),
    ready: "[data-question-answer]",
  },
  questions: {
    full: withQuestions([
      {
        id: "Q-51",
        undeliveredTo: "Acme Tracker",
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
  reminder: {
    full: withAsk("Q-61", {
      kind: "risk",
      head: HEAD,
      title: "High-risk changes in 7f65200 need your approval.",
      detail: "High-risk paths changed: src/auth/keys.ts.",
      link: `https://paws.example.com/dashboard/issues/${ITEM}#risk`,
      risk: {
        paths: ["src/auth/keys.ts"],
        summary: "Expire signed export URLs when a session ends.",
        findings: [],
      },
    }),
    ready: "#risk",
  },
  rounds: {
    full: reviewRounds(),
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

async function detailed(page: Page): Promise<void> {
  await showIssueView(page, "detailed");
}

const SIMPLE = new Set(["questions", "turns", "failed", "rounds"]);

export default Object.entries(SCENARIOS).flatMap(([scenario, { full, ready }]) => {
  if (scenario === "reminder") full.runs.find((run) => run.id === "r-103")!.activity = [];
  if (scenario === "export") {
    full.items.find((item) => item.id === ITEM)!.title =
      "Expire signed download links when a person signs out of their account";
    full.runs.find((run) => run.id === "r-103")!.activity = [
      "I traced how the export service creates a link.",
      "The link was valid for an hour, even after the session ended.",
      "I added a session check before each new download.",
      "The sign-out tests pass for new links. I found one question about older links.",
    ].map((text, i) => ({ text, kind: "thought", at: `2026-10-09T21:5${i}:00.000Z` }));
  }
  const api = statusApi(full);
  if (scenario === "rounds" || scenario === "reminder" || scenario === "export") {
    const detail = api[`/api/issues/${ITEM}`] as IssueDetailResponse;
    detail.request = {
      description: "Expire signed export URLs when a session ends.",
      acceptanceCriteria: "A cached URL must also expire when its session ends.",
    };
    if (scenario === "export") {
      detail.issueVmAttempts = [
        {
          attempt: 1,
          provider: "test",
          providerLabel: "Test",
          state: "awake",
          runner: "export-worker",
          host: null,
          requestedAt: "2026-10-09T21:18:00.000Z",
          createdAt: "2026-10-09T21:18:04.000Z",
          packagesAt: "2026-10-09T21:18:12.000Z",
          runnerInstallAt: "2026-10-09T21:19:12.000Z",
          runnerOnlineAt: "2026-10-09T21:19:30.000Z",
          endedAt: null,
          failure: null,
        },
      ];
    }
    detail.session = {
      pawsOnly: false,
      tracker: "Linear",
      mirrorQuestions: true,
      messageItemId: ITEM,
      questions: [],
      activities:
        scenario === "reminder"
          ? [
              {
                kind: "thought",
                at: "2026-10-10T22:01:00.000Z",
                body: `This has been waiting for your decision for a day. [Review the commit](/dashboard/issues/${ITEM}#risk)`,
              },
            ]
          : [],
    };
  }
  const base = { path: `/issues/${ITEM}`, api, widths: [1440, 390], ready };
  return [
    ...(SIMPLE.has(scenario)
      ? [
          {
            ...base,
            name: `issue-decision-${scenario}-simple`,
            act: async (page: Page) => {
              await showIssueView(page, "simple");
              if (scenario === "questions") await debugStyles(page);
            },
          },
        ]
      : []),
    {
      ...base,
      name: `issue-decision-${scenario}-detailed`,
      act: async (page: Page) => {
        await detailed(page);
        if (scenario === "reminder")
          await page.getByText("This has been waiting").first().scrollIntoViewIfNeeded();
      },
    },
  ];
}) satisfies Screen[];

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
