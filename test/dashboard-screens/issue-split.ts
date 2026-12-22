import type { Page } from "@playwright/test";
import type {
  StatusQuestion,
  StatusSplit,
  StatusSplitDraft,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

// The split proposal review on the parent issue, as the mock's `proposal` and `rejected`
// scenarios show it: two drafts where the second waits for the first.

const ID = "ENG-102";
const QUESTION = "Q-SPLIT";

const drafts: StatusSplitDraft[] = [
  {
    title: "Stream rows through one shared formatter interface",
    problem:
      "The CSV and JSON formatters each read the whole export into memory. An export with a million rows runs out of memory before the first byte is written.",
    change: [
      "Add a row formatter interface in packages/audit/format/index.ts that writes one row at a time. Move the CSV formatter onto it and cover quoting and line breaks in csv.test.ts.",
    ],
    acceptance: [
      "A CSV export of a million rows keeps memory under 200 MB.",
      "Fields with commas, quotes and line breaks are quoted.",
      "An export with no rows writes only the header line.",
    ],
    leaveAlone: "Leave the JSON formatter and the export job worker unchanged.",
    sizeBudget: 90,
    waitsFor: [],
  },
  {
    title: "Write JSON exports as a stream of records",
    problem:
      "The JSON formatter builds one array before it writes anything. The export integration test with a million rows reproduces the memory spike.",
    change: [
      "Use the row formatter from the first sub-issue in packages/audit/format/json.ts. Write the opening bracket, each record and the closing bracket as they arrive. Add regression tests in json.test.ts.",
    ],
    acceptance: [
      "A JSON export of a million rows keeps memory under 200 MB.",
      "The output parses as one JSON array with every record in order.",
      "An export with no rows writes an empty array.",
    ],
    leaveAlone: "Leave the CSV formatter and the row formatter interface unchanged.",
    sizeBudget: 140,
    waitsFor: [0],
  },
];

const split = (change: Partial<StatusSplit>): StatusSplit => ({
  id: "split-eng-102",
  status: "asked",
  questionId: QUESTION,
  stale: false,
  revision: 1,
  proposedAt: "2026-10-09T21:38:00.000Z",
  filedAt: null,
  closedAt: null,
  drafts,
  children: [],
  ...change,
});

const question: StatusQuestion = {
  id: QUESTION,
  itemId: ID,
  runId: "r-102",
  title: `The agent proposes splitting ${ID}`,
  body: "Separating the shared formatter lets the agent test streaming before the JSON writer uses it.",
  context: "",
  kind: "decision",
  urgency: "blocking",
  options: ["Split into 2 sub-issues", "Keep as one issue"],
  recommendedOption: null,
  answerable: true,
  askedAt: "2026-10-09T21:38:00.000Z",
  claimedBy: null,
  links: [{ label: "Answer in Linear", href: `https://linear.app/acme/issue/${ID}` }],
};

/** What every address answers while ENG-102 shows `value`, waiting on its question when asked. */
function apiFor(value: StatusSplit): Record<string, unknown> {
  const full = fullStatusFixture();
  if (value.status === "asked") {
    for (const entry of full.items) if (entry.id === ID) entry.state = "awaiting_input";
    for (const run of full.runs) if (run.itemId === ID) run.state = "awaiting_input";
    full.questions.push(structuredClone(question));
  }
  const api = statusApi(full);
  const path = `/api/issues/${ID}`;
  return { ...api, [path]: { ...(api[path] as object), split: value } };
}

const proposal = apiFor(split({}));
const rejected = apiFor(split({ status: "rejected", questionId: null }));

const detailed = async (page: Page) => {
  await page.locator("#issue-view-detailed").click();
  await page.locator('#issue-view-detailed[aria-pressed="true"]').waitFor();
};

const common = {
  path: `/issues/${ID}`,
  widths: [1440, 390],
  ready: "#issue-split .issue-split-draft",
};

export default [
  { ...common, name: "issue-split-proposal-simple", api: proposal },
  { ...common, name: "issue-split-proposal-detailed", api: proposal, act: detailed },
  {
    ...common,
    name: "issue-split-proposal-second-draft-detailed",
    api: proposal,
    act: async (page) => {
      await detailed(page);
      await page.locator('#issue-split [data-action="split-draft"][data-index="1"]').click();
      await page
        .locator('#issue-split [data-action="split-draft"][data-index="1"][aria-pressed="true"]')
        .waitFor();
    },
  },
  {
    ...common,
    name: "issue-split-proposal-buttons-detailed",
    api: proposal,
    act: async (page) => {
      await detailed(page);
      await page
        .locator("#issue-split .issue-split-choices")
        // The server's type check has no DOM types; the row is an element in the browser.
        .evaluate((row) =>
          (row as unknown as { scrollIntoView(options: object): void }).scrollIntoView({
            block: "center",
          }),
        );
    },
  },
  {
    ...common,
    name: "issue-split-proposal-suggest-edits-detailed",
    api: proposal,
    act: async (page) => {
      await detailed(page);
      await page.locator('#issue-split [data-action="split-feedback"][data-open="true"]').click();
      await page.locator("#issue-split .issue-split-feedback textarea").waitFor();
    },
  },
  { ...common, name: "issue-split-rejected-detailed", api: rejected, act: detailed },
] satisfies Screen[];
