import { expect, test } from "bun:test";
import { fullStatusFixture, mergeQueueOf, workStatus } from "../../test/fixtures";
import { parseMergeQueueResponse, type StatusMergeEntry, type WorkStatus } from "../contract";
import { esc } from "./format";
import { statusText } from "./meaning";
import { renderMergeQueue } from "./merge-queue";
import { mergeRows } from "./merge-queue-rows";

function rendered(more: Partial<StatusMergeEntry>, status?: WorkStatus): string {
  const full = fullStatusFixture();
  full.mergeQueue = [{ ...full.mergeQueue[0]!, ...more }];
  if (status) full.items.find(({ id }) => id === full.mergeQueue[0]!.itemId)!.status = status;
  const parsed = parseMergeQueueResponse(JSON.parse(JSON.stringify(mergeQueueOf(full))));
  if (!parsed.ok) throw new Error(parsed.error);
  return renderMergeQueue(parsed.response);
}

const WAITS: [line: string, facts: WorkStatus["facts"], shown: string][] = [
  ["Waiting for CI", { why: "checks", passed: 2, total: 5 }, "2 of 5 checks passed"],
  ["Waiting for ENG-107 to merge", { why: "ahead" }, "Waiting for ENG-107 to merge"],
  ["Waiting for an approval", {}, "Waiting for an approval"],
];

test.each(WAITS)("a row says the status of its issue: %s", (line, facts, shown) => {
  const status = workStatus({ means: "waiting", line, facts });
  const html = rendered({ detail: "Zzyzx" }, status);
  expect(html).toContain(esc(statusText(status)));
  expect(html).toContain(shown);
  expect(html).not.toContain("Zzyzx");
});

test("the steps of a row name the main commit from its field", () => {
  mergeRows.opened.set("ENG-101", true);
  const wait = { code: "branch_updated", main: "b2d0f18" } as const;
  const html = rendered({ waitingFor: "ci", wait, detail: "Zzyzx onto main a1c9e07", steps: [] });
  mergeRows.opened.clear();
  expect(html).toContain("<code>b2d0f18</code>");
  expect(html).not.toContain("<code>a1c9e07</code>");
});
