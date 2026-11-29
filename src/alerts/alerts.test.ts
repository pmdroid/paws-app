import { expect, test } from "bun:test";
import { agentQuotaExhausted } from "./alerts";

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
