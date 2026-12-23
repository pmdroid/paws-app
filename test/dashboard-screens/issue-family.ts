import type { Page, Route } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusQuestion,
  StatusSplit,
  StatusSplitChild,
  StatusSplitDraft,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

// The parent of an approved split and one of its sub-issues, as the mock's `approved`, `partial`,
// `finished`, `childask` and `childreply` scenarios show them. ENG-102 is the parent; ENG-101
// and ENG-104 are its sub-issues, the second waiting for the first to merge.

const PARENT = "ENG-102";
const FIRST = "ENG-101";
const SECOND = "ENG-104";
const QUESTION = "Q-FAMILY";
const REPLY = "Quote it. A field of spaces must survive a round trip.";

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
      "Use the row formatter from the first sub-issue in packages/audit/format/json.ts. Write the opening bracket, each record and the closing bracket as they arrive.",
    ],
    acceptance: [
      "A JSON export of a million rows keeps memory under 200 MB.",
      "The output parses as one JSON array with every record in order.",
    ],
    leaveAlone: "Leave the CSV formatter and the row formatter interface unchanged.",
    sizeBudget: 140,
    waitsFor: [0],
  },
];

const question: StatusQuestion = {
  id: QUESTION,
  itemId: FIRST,
  runId: "r-101",
  title: "Should a field that holds only spaces be quoted?",
  body: "The export has a note field with three spaces. The CSV reader in the import job trims unquoted fields, so the value comes back empty. Should the formatter quote it, or write it as it is?",
  context: "",
  kind: "decision",
  urgency: "blocking",
  options: [],
  recommendedOption: null,
  answerable: true,
  askedAt: "2026-10-09T21:46:00.000Z",
  claimedBy: null,
  links: [],
};

const child = (
  position: number,
  state: NonNullable<StatusSplitChild["state"]>,
  change: Partial<StatusSplitChild> = {},
): StatusSplitChild => {
  const identifier = position === 0 ? FIRST : SECOND;
  return {
    position,
    identifier,
    url: `https://linear.app/acme/issue/${identifier}`,
    merged: false,
    path: `/dashboard/issues/${identifier}`,
    state,
    questions: [],
    ...change,
  };
};

const split = (children: StatusSplitChild[], closedAt: string | null = null): StatusSplit => ({
  id: "split-eng-102",
  status: "approved",
  questionId: null,
  stale: false,
  revision: 1,
  proposedAt: "2026-10-09T21:38:00.000Z",
  filedAt: "2026-10-09T21:40:00.000Z",
  closedAt,
  drafts,
  children,
});

const FIRST_MERGED = { merged: true, mergedAt: "2026-10-09T21:52:00.000Z" };

const approved = split([child(0, "merge_queue"), child(1, "queued")]);
const partial = split([child(0, "merged", FIRST_MERGED), child(1, "verifying")]);
const finished = split(
  [
    child(0, "merged", FIRST_MERGED),
    child(1, "merged", { merged: true, mergedAt: "2026-10-09T22:05:00.000Z" }),
  ],
  "2026-10-09T22:05:00.000Z",
);
const asking = split([
  child(0, "awaiting_input", { questions: [structuredClone(question)] }),
  child(1, "queued"),
]);
const replied = split([child(0, "verifying"), child(1, "queued")]);

/** The fixture with ENG-102 parked as the split's parent and its two sub-issues retitled. */
function family() {
  const full = fullStatusFixture();
  for (const entry of full.items) {
    if (entry.id === PARENT) {
      entry.title = "Stream audit exports without loading every row";
      entry.state = "completed";
    }
    if (entry.id === FIRST) entry.title = drafts[0]!.title;
    if (entry.id === SECOND) entry.title = drafts[1]!.title;
  }
  for (const run of full.runs) if (run.itemId === PARENT) run.state = "done";
  return full;
}

function issue(api: Record<string, unknown>, id: string): IssueDetailResponse {
  return api[`/api/issues/${id}`] as IssueDetailResponse;
}

/** What every address answers while the parent shows `value`. */
function parentApi(value: StatusSplit): Record<string, unknown> {
  const api = statusApi(family());
  const path = `/api/issues/${PARENT}`;
  return { ...api, [path]: { ...issue(api, PARENT), questions: [], split: value } };
}

/** The first sub-issue's own page, in the merge queue, naming its parent. */
function subIssueApi(): Record<string, unknown> {
  const api = statusApi(family());
  const path = `/api/issues/${FIRST}`;
  return {
    ...api,
    [path]: {
      ...issue(api, FIRST),
      splitParent: {
        identifier: PARENT,
        path: `/dashboard/issues/${PARENT}`,
        position: 0,
        split: approved,
      },
    },
  };
}

const detailed = async (page: Page) => {
  await page.locator("#issue-view-detailed").click();
  await page.locator('#issue-view-detailed[aria-pressed="true"]').waitFor();
};

/**
 * Types a reply into the sub-issue's question on the parent and sends it. The answer route says
 * it was taken, and from then on the parent reads as the mock's `childreply` scenario.
 */
const reply = async (page: Page) => {
  await detailed(page);
  const answered = parentApi(replied)[`/api/issues/${PARENT}`];
  await page.route(
    (url) => url.pathname === "/api/questions/answer",
    async (route: Route) => {
      await page.route(
        (url) => url.pathname === `/api/issues/${PARENT}`,
        (next: Route) => next.fulfill({ json: answered }),
      );
      await route.fulfill({ json: { ok: true } });
    },
  );
  await page.locator(`#reply-${QUESTION}`).fill(REPLY);
  await page.locator(`form[data-question-answer="${QUESTION}"] button[type="submit"]`).click();
  await page.locator(`[data-replied-question="${QUESTION}"]`).waitFor();
  // Leave no sub-issue card under the pointer, so none shows its hover state.
  await page.mouse.move(0, 0);
};

const WIDTHS = [1440, 390];

const parent = { path: `/issues/${PARENT}`, widths: WIDTHS, ready: ".issue-family-children" };

const scenarios = [
  ["approved", parentApi(approved)],
  ["partial", parentApi(partial)],
  ["finished", parentApi(finished)],
  ["childask", parentApi(asking)],
] as const;

function nativeProposalApi(): Record<string, unknown> {
  const full = family();
  const native = full.items.find((item) => item.id === PARENT)!;
  native.id = "PAWS-102";
  native.state = "awaiting_input";
  native.links = [];
  delete native.session;
  const id = "Q-NATIVE-SPLIT";
  full.questions.push({
    ...question,
    id,
    itemId: native.id,
    runId: null,
    title: "The agent proposes splitting PAWS-102",
    body: "",
    options: ["Split into 2 sub-issues", "Keep as one issue"],
    links: [],
  });
  const api = statusApi(full);
  return {
    ...api,
    ["/api/issues/PAWS-102"]: {
      ...issue(api, native.id),
      split: { ...approved, status: "asked", questionId: id, filedAt: null, children: [] },
    },
  };
}

export default [
  {
    name: "native-split-proposal",
    path: "/issues/PAWS-102",
    widths: [1440],
    api: nativeProposalApi(),
    ready: '[data-question-answer="Q-NATIVE-SPLIT"]',
    act: async (page) => {
      const approve = page.locator(
        '[data-question-answer="Q-NATIVE-SPLIT"] button[value="Split into 2 sub-issues"]',
      );
      await approve.scrollIntoViewIfNeeded();
    },
  },
  ...scenarios.map(([scenario, api]) => ({
    ...parent,
    name: `issue-family-${scenario}-detailed`,
    api,
    act: detailed,
  })),
  { ...parent, name: "issue-family-approved-simple", api: scenarios[0][1] },
  { ...parent, name: "issue-family-childask-simple", api: scenarios[3][1] },
  { ...parent, name: "issue-family-childreply-detailed", api: scenarios[3][1], act: reply },
  {
    name: "issue-family-sub-issue-detailed",
    path: `/issues/${FIRST}`,
    widths: WIDTHS,
    ready: ".issue-family-back",
    api: subIssueApi(),
    act: detailed,
  },
] satisfies Screen[];
