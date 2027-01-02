import { describe, expect, test } from "bun:test";
import { fullStatusFixture, issueResource } from "../test/fixtures";
import { savedMove } from "../test/place";
import { parseIssueDetailResponse, readTimeCost } from "./contract";
import { issueVmRate } from "./live/time-cost-reads";
import { timeCostFor } from "./live/time-costs";

const T0 = Date.UTC(2026, 11, 1, 10);
const MIN = 60_000;

function model() {
  return timeCostFor(
    [
      {
        workItemId: "item-1",
        role: "issue",
        key: "item-1",
        title: "No external issue",
        state: "agent",
        createdAt: T0,
        events: [
          {
            at: T0 + MIN,
            ...savedMove("slot", "agent"),
            event: "dispatched",
            kind: "transition",
            reason: null,
          },
        ],
      },
      {
        workItemId: "item-2",
        role: "sibling",
        key: "item-2",
        title: "Sibling",
        state: "slot",
        createdAt: T0,
        events: [],
      },
    ],
    {
      agent: [
        {
          id: "u",
          itemId: "item-1",
          workspaceId: "workspace",
          commandId: "c",
          observedAt: T0 + 2 * MIN,
          costMicros: null,
          currency: null,
          estimateMicros: 1_200,
          estimable: true,
          turn: true,
        },
      ],
      vms: [],
      ledger: [],
      ledgerDays: [],
    },
    T0 + 10 * MIN,
    issueVmRate,
  );
}

function detail(timeCost?: unknown) {
  const full = fullStatusFixture();
  const body = issueResource(full, full.items[0]!.id) as unknown as Record<string, unknown>;
  return JSON.parse(JSON.stringify(timeCost === undefined ? body : { ...body, timeCost }));
}

describe("issue time and cost contract", () => {
  test("reads the model the server builds, group and per-state figures included", () => {
    const built = model();
    const parsed = parseIssueDetailResponse(detail(built));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.timeCost).toEqual(JSON.parse(JSON.stringify(built)));
    expect(parsed.response.timeCost?.group).toBeDefined();
    expect(parsed.response.timeCost?.issue.agent.status).toBe("estimated");
  });

  test("an older server's body without the model still parses", () => {
    const parsed = parseIssueDetailResponse(detail());
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.timeCost).toBeUndefined();
  });

  test("an older model without VM rates still parses; a negative rate is refused", () => {
    const older = JSON.parse(JSON.stringify(model()));
    delete older.issue.vm.rates;
    expect(readTimeCost(older)?.issue.vm.rates).toBeUndefined();
    const rated = JSON.parse(JSON.stringify(model()));
    rated.issue.vm.rates = [{ currency: "USD", hourlyMicros: 600_000 }];
    expect(readTimeCost(rated)?.issue.vm.rates).toEqual([
      { currency: "USD", hourlyMicros: 600_000 },
    ]);
    rated.issue.vm.rates[0].hourlyMicros = -1;
    expect(readTimeCost(rated)).toBeUndefined();
  });

  test("a model this client can't read is left out and the issue still renders", () => {
    const broken = JSON.parse(JSON.stringify(model()));
    broken.issue.agent.status = "guessed";
    const errors: unknown[] = [];
    expect(readTimeCost(broken, "timeCost", (error) => errors.push(error))).toBeUndefined();
    expect(errors).toHaveLength(1);
    const parsed = parseIssueDetailResponse(detail(broken));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.response.timeCost).toBeUndefined();
    expect(parsed.response.issue.id).toBeTruthy();
  });

  test("rejects an estimate larger than its amount and a negative duration", () => {
    const estimate = JSON.parse(JSON.stringify(model()));
    estimate.issue.agent.amounts[0].estimatedMicros = 10_000;
    expect(readTimeCost(estimate)).toBeUndefined();
    const negative = JSON.parse(JSON.stringify(model()));
    negative.items[0].intervals[0].ms = -1;
    expect(readTimeCost(negative)).toBeUndefined();
  });
});
