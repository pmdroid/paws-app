import { overviewOf, fullStatusFixture, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { render } from "./render";
import { renderPerformance } from "./performance";

const NOW = "2026-10-22T04:40:00.000Z";

function at(secondsAgo: number): string {
  return new Date(Date.parse(NOW) - secondsAgo * 1000).toISOString();
}

function burst(): FullStatus {
  const snapshot = fullStatusFixture();
  snapshot.generatedAt = NOW;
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

describe("Linear budget on the overview", () => {
  test("desktop: one line for the hold and one for the budget", () => {
    const html = overview(burst());
    expect(html).toContain('role="alert" aria-label="Issue tracker alerts"');
    expect(html).toContain("Linear rate limit: waiting until 04:55 UTC");
    expect(html).toContain("Linear request budget is low. 0 of 1500 requests left this hour");
  });

  test("a healthy budget is visible on Performance even without historical metrics", () => {
    const snapshot = fullStatusFixture();
    snapshot.items = [];
    snapshot.questions = [];
    snapshot.linearBudget = {
      requestsRemaining: 1499,
      requestsLimit: 1500,
      resetAt: null,
      holdUntil: null,
    };
    const html = overview(snapshot);
    expect(html).not.toContain("Issue tracker alerts");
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

  test("a snapshot without a budget renders the overview as before", () => {
    expect(overview(fullStatusFixture())).not.toContain("Issue tracker alerts");
  });

  test("an active hold is actionable on its own and expired budgets stay quiet", () => {
    const snapshot = burst();
    const budget = snapshot.linearBudget!;
    budget.requestsRemaining = 1499;
    expect(overview(snapshot)).toContain("Linear rate limit: waiting until 04:55 UTC");
    expect(overview(snapshot)).not.toContain("requests left this hour");
    budget.requestsRemaining = 0;
    budget.holdUntil = at(0);
    budget.resetAt = at(0);
    expect(overview(snapshot)).not.toContain("Issue tracker alerts");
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
    expect(html).toContain('role="alert" aria-label="Issue tracker alerts"');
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

  test("the overview contract carries the budget and rejects a bad timestamp", () => {
    const parsed = overviewOf(burst());
    expect(parsed.linearBudget).toEqual(burst().linearBudget!);
    const budget = burst();
    budget.linearBudget!.holdUntil = "later";
    expect(() => overviewOf(budget)).toThrow();
  });
});
