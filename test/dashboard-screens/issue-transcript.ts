import type { Page } from "@playwright/test";
import type {
  IssueDetailResponse,
  StatusActivity,
  StatusItem,
  StatusRun,
  TranscriptEntry,
} from "../../src/dashboard/src/contract";
import { fullStatusFixture, type FullStatus } from "../../src/dashboard/test/fixtures";
import { statusApi, type Screen } from "./screen";

// The issue page's agent transcript feed and its steer form, in the mockup's scenarios, and the
// full transcript page. Fixture data only: the pictures are published.

const ID = "ENG-102";
const RUN = "r-102";
const at = (clock: string) => `2026-10-09T${clock}:00.000Z`;

const DIFF = [
  "diff --git a/packages/audit/format/csv.ts b/packages/audit/format/csv.ts",
  "--- a/packages/audit/format/csv.ts",
  "+++ b/packages/audit/format/csv.ts",
  "@@ -1,4 +1,6 @@",
  "-export function toCsv(rows: Row[]): string {",
  '-  return [header(rows[0]), ...rows.map(line)].join("\\n");',
  "+export async function* toCsv(pages: AsyncIterable<Row[]>): AsyncGenerator<string> {",
  "+  let first = true;",
  "+  for await (const rows of pages) {",
  "+    if (first) yield header(rows[0]);",
  "+    first = false;",
  "+    yield* rows.map(line);",
].join("\n");

/** The run's updates, oldest first, shaped like the mockup's feed. */
const ACTIVITY: StatusActivity[] = [
  { at: at("21:40"), kind: "system", text: "ACP session started with Gemini." },
  {
    at: at("21:48"),
    kind: "thought",
    text: "I'll check how the export rows are read, then make the CSV formatter stream so a large export stays in constant memory.",
  },
  {
    at: at("21:50"),
    kind: "tool",
    text: "Read 2 files\npackages/audit/format/csv.ts    Builds the whole file in memory.\npackages/audit/format/index.ts  Picks a formatter by file type.",
  },
  {
    at: at("21:52"),
    kind: "thought",
    text: "The reader already yields rows a page at a time. I'll write each page as it arrives and keep the header on the first page only.",
  },
  { at: at("21:55"), kind: "tool", text: `Edited packages/audit/format/csv.ts\n${DIFF}` },
  {
    at: at("22:02"),
    kind: "thought",
    text: "I added tests for quoting, an empty page and a stream of a million rows.",
  },
  {
    at: at("22:06"),
    kind: "tool",
    text: "bun test packages/audit/format\n✓ quotes fields with commas\n✓ writes the header once\n✓ streams 1,000,000 rows\n3 pass\n0 fail",
  },
  { at: at("22:08"), kind: "ok", text: "typecheck: 0 errors" },
];

type Change = (item: StatusItem, run: StatusRun, full: FullStatus) => void;

/** Every GET the issue page reads, with ENG-102's run and session changed by `change`. */
function scenario(change: Change = () => {}): Record<string, unknown> {
  const full = fullStatusFixture();
  const item = full.items.find((entry) => entry.id === ID)!;
  const run = full.runs.find((entry) => entry.id === RUN)!;
  run.activity = structuredClone(ACTIVITY);
  change(item, run, full);
  const api = statusApi(full);
  const detail = api[`/api/issues/${ID}`] as IssueDetailResponse;
  // The item's Paws session takes a message, so the steer form shows.
  detail.session = {
    pawsOnly: false,
    mirrorQuestions: true,
    messageItemId: ID,
    activities: [],
    questions: [],
  };
  return api;
}

const paused: Change = (item, run) => {
  item.doing = { kind: "paused", runners: [], since: null };
  run.state = "paused";
};

const conflict: Change = (item) => {
  item.timeline = [
    ...(item.timeline ?? []),
    {
      at: at("22:10"),
      kind: "restart",
      from: "merge_queue",
      to: "running",
      event: "restart",
      reason: "conflict",
      actor: null,
    },
  ];
};

const verifying: Change = (item, run) => {
  item.state = "verifying";
  run.state = "verifying";
};

/**
 * Scroll so the steer form sits near the top, below the page's 44px sticky bar, as a person
 * reading the transcript would.
 */
async function showSteer(page: Page): Promise<void> {
  // A string, because the screens are typed without the DOM library.
  await page.evaluate(
    'document.getElementById("issue-steer")?.scrollIntoView({ block: "start" }); window.scrollBy(0, -72);',
  );
}

async function detailed(page: Page): Promise<void> {
  await page.locator("#issue-view-detailed").click();
  await page.locator(".issue-feed-entry").first().waitFor();
  await showSteer(page);
}

async function simple(page: Page): Promise<void> {
  await page.locator("#issue-view-simple").click();
  await page.locator('#issue-view-simple[aria-pressed="true"]').waitFor();
  await showSteer(page);
}

const SCENARIOS: [string, Change][] = [
  ["running", () => {}],
  ["paused", paused],
  ["conflict", conflict],
  ["verifying", verifying],
];

/** The full transcript: two agent sessions of the same run, as the transcript route answers. */
const TRANSCRIPT: TranscriptEntry[] = [
  { at: at("21:20"), kind: "system", text: "Agent turn ended.", session: 1 },
  ...ACTIVITY.map((entry) => ({
    ...entry,
    // On the full transcript page agent messages arrive as `system` lines.
    kind: entry.kind === "thought" ? ("system" as const) : entry.kind,
    session: 2,
  })),
];

export default [
  ...SCENARIOS.flatMap(([name, change]): Screen[] => {
    const api = scenario(change);
    return [
      {
        name: `issue-transcript-${name}-detailed`,
        path: `/issues/${ID}`,
        api,
        widths: [1440, 390],
        ready: "#issue-steer",
        act: detailed,
      },
      {
        name: `issue-transcript-${name}-simple`,
        path: `/issues/${ID}`,
        api,
        widths: [1440, 390],
        ready: "#issue-steer",
        act: simple,
      },
    ];
  }),
  {
    name: "issue-transcript-full",
    path: `/runs/${RUN}/transcript`,
    api: { "/api/runs/transcript": TRANSCRIPT },
    widths: [1440, 390],
    ready: ".issue-feed-entry",
  },
] satisfies Screen[];
