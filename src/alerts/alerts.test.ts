import { expect, test } from "bun:test";
import { agentQuotaExhausted, mergeStalled, normalizeFailure } from "./alerts";

test.each([0, 1, 3])("quota alert with %i waiting issues", (count) => {
  const identifiers = Array.from({ length: count }, (_, i) => `PAS-${i + 1}`);
  const [alert] = agentQuotaExhausted(
    {
      accounts: [
        {
          agent: "claude",
          accountId: "account",
          label: "Team",
          resetsAt: Date.UTC(2026, 10, 29, 3, 30),
          since: 0,
        },
      ],
      paused: identifiers.map((identifier) => ({ agent: "claude", identifier })),
      queued: [],
    },
    0,
  );
  expect(alert?.title).toBe(
    "Claude usage limit reached until Sun 29 Nov 03:30 UTC" +
      (count
        ? `, ${count} ${count === 1 ? "issue" : "issues"} waiting: ${identifiers.join(", ")}`
        : ""),
  );
  expect(alert?.detail).toBe(
    (count ? "" : "No issue waits for it yet. ") +
      "Paws continues on its own as soon as the quota is free again.",
  );
  if (count) expect(alert?.count).toBe(count);
  else expect(alert).not.toHaveProperty("count");
});

const MIN = 60_000;
const stalled = (lastMergeAt: number | null) => ({
  waiting: [
    { identifier: "PAS-1", since: 0, hold: "GitHub rate limit, resets 08:00 UTC" },
    { identifier: "PAS-2", since: 5 * MIN, hold: "GitHub rate limit, resets 08:00 UTC" },
  ],
  lastMergeAt,
  mainFailedChecks: ["test"],
});

test("merge stall warns after 50 minutes with count, age and cause", () => {
  expect(mergeStalled(stalled(null), 50 * MIN)).toEqual([
    {
      id: "merge_stalled",
      severity: "warning",
      title: "2 items ready to merge, none merged for 50 min",
      detail:
        "Main's latest CI failed: test. Most common hold: GitHub rate limit, resets 08:00 UTC (2 of 2).",
      since: 0,
      count: 2,
    },
  ]);
});

test("a merge clears the stall", () => {
  expect(mergeStalled(stalled(49 * MIN), 50 * MIN)).toEqual([]);
  expect(mergeStalled({ ...stalled(null), waiting: [] }, 50 * MIN)).toEqual([]);
});

test("merge stall turns critical after two hours", () => {
  const [alert] = mergeStalled({ ...stalled(null), mainFailedChecks: null }, 130 * MIN);
  expect(alert?.severity).toBe("critical");
  expect(alert?.title).toBe("2 items ready to merge, none merged for 2 h 10 min");
  expect(alert?.detail).toStartWith("No failed CI on main recorded since the last merge.");
});

test.each([
  [
    "Agent preparation failed after 3 retries.\nimplementer preparation failed: claude (claude-opus-4-5) did not report a concrete session model",
    "Agent preparation failed after 2 retries.\nimplementer preparation failed: claude (claude-opus-4-5) did not report a concrete session model",
    "Agent preparation failed after # retries. implementer preparation failed: claude (claude-opus-#-#) did not report a concrete session model",
  ],
  [
    "Stopped after 3 retries. Classifier answer for PAS-2861 at position 0: JSON Parse error: Unrecognized token '>'",
    "Stopped after 3 retries. Classifier answer for PAS-2870 at position 12: JSON Parse error: Unrecognized token '>'",
    "Stopped after # retries. Classifier answer for <id> at position #: JSON Parse error: Unrecognized token '>'",
  ],
  [
    "tar: /var/lib/paws-runner/spool/01M8MB0HAT3V6FYKP6S98RBAHS/repo/src/index.ts: Cannot open: Function not implemented (ENOSYS) at 4f2a9c1e",
    "tar: ./work/01M8MC2QW7ZK3T9V5X1Y4B6N8D/repo/package.json: Cannot open: Function not implemented (ENOSYS) at 9b07d3e5a1c2",
    "tar: <path>: Cannot open: Function not implemented (ENOSYS) at <sha>",
  ],
])("normalizeFailure strips ids, SHAs, numbers and paths", (first, second, normalized) => {
  expect(normalizeFailure(first)).toBe(normalized);
  expect(normalizeFailure(second)).toBe(normalized);
});
