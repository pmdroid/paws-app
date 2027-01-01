import { expect, test } from "bun:test";
import { fullStatusFixture, mergeQueueOf } from "../../test/fixtures";
import {
  parseMergeQueueResponse,
  type StatusCiWait,
  type StatusMergeEntry,
  type StatusMergeWait,
} from "../contract";
import { renderMergeQueue } from "./merge-queue";
import { mergeRows } from "./merge-queue-rows";

const ciWait: StatusCiWait = { head: null, startedAt: null, checks: [], passed: 2, total: 5 };
type Case = [
  waitingFor: StatusMergeEntry["waitingFor"],
  wait: StatusMergeWait | null,
  detail: string,
  status: string,
  noted: boolean,
  more?: Partial<StatusMergeEntry>,
];

const branch = "Branch updated onto main a1c9e07, waiting for CI.";
const CASES: Case[] = [
  ["ci", { code: "disk_full" }, "Paws's host is out of disk space (/tmp)", "out of disk", true],
  ["ci", { code: "runner_slot" }, "Waiting for a runner slot.", "Waiting for a runner slot", true],
  ["ci", { code: "no_checks" }, "Waiting for CI on the candidate commit.", "Waiting on CI", false],
  ["ci", { code: "branch_updated", main: "a1c9e07" }, branch, "Waiting on CI", true],
  [
    "ci",
    { code: "checks", passed: 2, total: 5 },
    "Waiting for checks: lint.",
    "Waiting on CI · 2 of 5 checks",
    true,
    { ciWait },
  ],
  [
    "ahead",
    null,
    "Starts when #418 merges",
    "Waiting for ENG-107",
    false,
    { after: { itemId: "ENG-107", files: [] } },
  ],
  [
    "review",
    { code: "changes_requested" },
    "Changes were requested on the pull request.",
    "Changes requested",
    true,
  ],
  [
    "review",
    { code: "approval" },
    "Waiting for an approving review on the pull request.",
    "Waiting for review",
    false,
  ],
  ["review", null, "A wait from before the update.", "Waiting for review", true],
  ["closeout", null, "Re-checking, keeps its place.", "Re-checking, keeps its place", false],
];

function rendered([waitingFor, wait, , , , more]: Case, detail: string): string {
  const full = fullStatusFixture();
  const entry = { ...full.mergeQueue[0]!, waitingFor, detail, ...more };
  delete entry.wait;
  full.mergeQueue = [{ ...entry, ...(wait ? { wait } : {}) }];
  const parsed = parseMergeQueueResponse(JSON.parse(JSON.stringify(mergeQueueOf(full))));
  if (!parsed.ok) throw new Error(parsed.error);
  return renderMergeQueue(parsed.response);
}

const NAMED = CASES.map((row) => [row[0], row[1], row] as const);

test.each(NAMED)("a row that waits for %s %o shows it whatever its words", (_for, _wait, row) => {
  const [, , detail, status, noted] = row;
  const word = "Zzyzx";
  const plain = rendered(row, detail.replace(/\.$/, ""));
  const other = rendered(row, word);
  expect(plain).toContain(status);
  expect(other).toContain(status);
  expect(other.includes(word)).toBe(noted);
  if (!noted) expect(other).toBe(plain);
});

test("the steps of a row name the main commit from its field", () => {
  mergeRows.opened.set("ENG-101", true);
  const wait = { code: "branch_updated", main: "b2d0f18" } as const;
  const html = rendered(["ci", wait, "", "", true, { steps: [] }], "Zzyzx onto main a1c9e07");
  mergeRows.opened.clear();
  expect(html).toContain("<code>b2d0f18</code>");
  expect(html).not.toContain("<code>a1c9e07</code>");
});
