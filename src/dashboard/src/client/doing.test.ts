import { expect, test } from "bun:test";
import { doingLabel } from "./doing";
import { issueStatus } from "./issue-status";

test("a queued item starting its issue VM reads as working on that VM", () => {
  const item = {
    state: "queued" as const,
    doing: { kind: "vm" as const, runners: [], since: null },
    mergePhase: undefined,
  };
  expect(doingLabel(item)).toBe("Starting its issue VM");
  expect(
    issueStatus({
      item,
      run: undefined,
      journey: { step: "queued", tone: "now", headline: "Queued" },
      needsPerson: false,
    }),
  ).toEqual({ kind: "working", glyph: "running", label: "Starting issue VM" });
  expect(
    issueStatus({
      item: { ...item, doing: { kind: "slot", runners: [], since: null } },
      run: undefined,
      journey: { step: "queued", tone: "now", headline: "Queued" },
      needsPerson: false,
    }).label,
  ).toBe("Waiting");
});
