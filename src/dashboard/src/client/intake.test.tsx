import { overviewOf, fullStatusFixture, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import type { StatusIntakeEntry } from "../contract";
import { render } from "./render";
import { renderPerformance } from "./performance";

const NOW = "2026-10-22T04:40:00.000Z";

function at(secondsAgo: number): string {
  return new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();
}

function waiting(
  issue: string,
  title: string | null,
  secondsAgo: number,
  patch: Partial<StatusIntakeEntry> = {},
): StatusIntakeEntry {
  return {
    issue,
    title,
    receivedAt: at(secondsAgo),
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    ...patch,
  };
}

function burst(): FullStatus {
  const snapshot = fullStatusFixture();
  snapshot.generatedAt = NOW;
  snapshot.intake = [
    waiting("ENG-301", "Export audit log as CSV", 240, {
      attempts: 2,
      nextAttemptAt: at(-30),
      lastError: "Linear GraphQL: RATELIMITED",
    }),
    waiting("ENG-302", "Paginate the audit log", 200, { nextAttemptAt: at(-45) }),
    waiting("ENG-303", null, 90, {
      attempts: 1,
      nextAttemptAt: at(-60),
      lastError: "a-very-long-error-message-without-spaces-".repeat(6),
    }),
  ];
  snapshot.linearBudget = {
    requestsRemaining: 0,
    requestsLimit: 1500,
    resetAt: "2026-10-22T04:55:00.000Z",
    holdUntil: "2026-10-22T04:55:00.000Z",
  };
  return snapshot;
}

function overview(snapshot: FullStatus): string {
  return render({
    route: { view: "overview" },
    phase: "ready",
    overview: overviewOf(snapshot),
    error: null,
    engineUrl: null,
  }).content;
}

describe("intake queue and Linear budget on the overview", () => {
  test("desktop: one line for the queue, the hold, the budget and every waiting issue", () => {
    const html = overview(burst());
    expect(html).toContain('role="alert" aria-label="Linear and intake alerts"');
    expect(html).toContain("Intake: 3 waiting, oldest 4 min, next in 15 min");
    expect(html).toContain("Linear rate limit: waiting until 04:55 UTC");
    expect(html).toContain("Linear request budget is low. 0 of 1500 requests left this hour");
    expect(html.match(/class="intake-row"/g)).toHaveLength(3);
    expect(html.indexOf("ENG-301")).toBeLessThan(html.indexOf("ENG-302"));
    expect(html.indexOf("ENG-302")).toBeLessThan(html.indexOf("ENG-303"));
    expect(html).toContain("<b>Export audit log as CSV</b>");
    expect(html).toContain("Waiting 4 min · 2 failed attempts · retry in 30 s");
    expect(html).toContain("Last error: Linear GraphQL: RATELIMITED");
    expect(html).toContain("Waiting 90 s · 1 failed attempt · retry in 60 s");
  });

  test("without a hold the next intake is the earliest retry, or now when one is ready", () => {
    const snapshot = burst();
    snapshot.linearBudget = {
      requestsRemaining: 1180,
      requestsLimit: 1500,
      resetAt: null,
      holdUntil: null,
    };
    let html = overview(snapshot);
    expect(html).toContain("Intake: 3 waiting, oldest 4 min, next in 30 s");
    expect(html).not.toContain("requests left this hour");
    expect(html).not.toContain("Linear rate limit");
    snapshot.intake![1]!.nextAttemptAt = null;
    html = overview(snapshot);
    expect(html).toContain("Intake: 3 waiting, oldest 4 min, next now");
  });

  test("a healthy budget is visible on Performance even without historical metrics", () => {
    const snapshot = fullStatusFixture();
    snapshot.items = [];
    snapshot.questions = [];
    snapshot.intake = [];
    snapshot.linearBudget = {
      requestsRemaining: 1499,
      requestsLimit: 1500,
      resetAt: null,
      holdUntil: null,
    };
    const html = overview(snapshot);
    expect(html).not.toContain("Linear and intake alerts");
    expect(html).not.toContain("requests left this hour");
    const performance = renderPerformance({
      range: "24h",
      data: { from: 0, to: 1, series: [], items: [], checks: [] },
      loading: false,
      error: null,
      linearBudget: snapshot.linearBudget,
    });
    expect(performance).toContain('data-perf-section="services"');
    expect(performance).toContain("Linear, GitHub and the dashboard");
    expect(performance).toContain("1,499 of 1,500 left");
    expect(performance).toContain("No hold active");
  });

  test("a waiting intake shows even before any issue exists", () => {
    const snapshot = burst();
    snapshot.items = [];
    snapshot.questions = [];
    expect(overview(snapshot)).toContain("Intake: 3 waiting");
  });

  test("a snapshot without intake data renders the overview as before", () => {
    expect(overview(fullStatusFixture())).not.toContain("Linear and intake alerts");
  });

  test("an active hold is actionable on its own and expired budgets stay quiet", () => {
    const snapshot = burst();
    snapshot.intake = [];
    const budget = snapshot.linearBudget!;
    budget.requestsRemaining = 1499;
    expect(overview(snapshot)).toContain("Linear rate limit: waiting until 04:55 UTC");
    expect(overview(snapshot)).not.toContain("requests left this hour");
    budget.requestsRemaining = 0;
    budget.holdUntil = at(0);
    budget.resetAt = at(0);
    expect(overview(snapshot)).not.toContain("Linear and intake alerts");
  });

  test("a webhook Linear may have disabled is a warning with the fix", () => {
    const snapshot = fullStatusFixture();
    snapshot.generatedAt = NOW;
    snapshot.linearWebhook = {
      warning:
        "Linear may have disabled the Paws webhook: the catch-up poll found events no webhook delivered.",
      fix: "In Linear, open Settings > API > Applications > Paws, re-enable its webhook.",
      lastVerifiedAt: at(40 * 60),
    };
    const html = overview(snapshot);
    expect(html).toContain('role="alert" aria-label="Linear and intake alerts"');
    expect(html).toContain('<details id="overview-webhook"><summary>');
    expect(html).toContain("Linear webhooks are delayed.</summary>");
    expect(html).toContain(
      "<p>Linear may have disabled the Paws webhook: the catch-up poll found events no webhook delivered. Last confirmed delivery was 40m ago. In Linear, open Settings &gt; API &gt; Applications &gt; Paws, re-enable its webhook.",
    );
    expect(html).toContain('<a href="/workspace/integrations">Open integrations</a>');
    snapshot.linearWebhook.warning =
      "Linear session webhooks aren't arriving; Paws is polling every minute";
    snapshot.linearWebhook.lastVerifiedAt = at(481 * 60);
    const delayed = overview(snapshot);
    expect(delayed).toContain(
      "Linear webhooks are delayed. Paws is polling every minute.</summary>",
    );
    expect(delayed).toContain("<p>Last confirmed delivery was 8h 1m ago.");
    expect(overviewOf(snapshot).linearWebhook).toEqual(snapshot.linearWebhook!);
    expect(overview(fullStatusFixture())).not.toContain('role="alert"');
  });

  test("the overview contract carries the queue and budget and rejects a bad timestamp", () => {
    const parsed = overviewOf(burst());
    expect(parsed.intake).toEqual(burst().intake!);
    expect(parsed.linearBudget).toEqual(burst().linearBudget!);
    const broken = burst();
    broken.intake![0]!.receivedAt = "soon";
    expect(() => overviewOf(broken)).toThrow();
    const budget = burst();
    budget.linearBudget!.holdUntil = "later";
    expect(() => overviewOf(budget)).toThrow();
  });
});
