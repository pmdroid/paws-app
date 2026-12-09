import { describe, expect, test } from "bun:test";
import type { StatusItem, StatusItemEvent } from "../contract";
import { fullStatusFixture, pageData, withRuleResults } from "../../test/fixtures";
import { emptyCloseoutView } from "./closeout";
import { journey, journeyStepper } from "./journey";
import { render } from "./render";

const event = (
  from: string,
  to: string,
  name: string,
  reason: string | null = null,
): StatusItemEvent => ({
  at: "2026-11-02T01:00:00.000Z",
  kind: name === "restart" ? "restart" : "transition",
  from,
  to,
  event: name,
  reason,
  actor: null,
});

function item(state: StatusItem["state"], timeline: StatusItemEvent[] = []): StatusItem {
  const base = fullStatusFixture().items.find((entry) => entry.id === "ENG-101")!;
  return { ...base, state, timeline, doing: undefined };
}

const accepted = [
  event("queued", "running", "dispatched"),
  event("running", "verifying", "turn_ended"),
  event("verifying", "merge_queue", "closeout_accepted"),
];

describe("issue journey", () => {
  test("a restart for a merge conflict reads as fixing merge conflicts, with the reason", () => {
    const value = journey(
      item("running", [
        ...accepted,
        event("merge_queue", "queued", "restart", "conflict"),
        event("queued", "running", "dispatched"),
      ]),
      undefined,
      undefined,
    );
    expect(value.step).toBe("fixing");
    expect(value.headline).toBe("Fixing merge conflicts");
    expect(value.reason).toContain("Main moved under this pull request");
    expect(value.pill).toEqual(["running", "Fixing merge conflicts"]);
  });

  test("Closeout findings read as fixing review comments until the agent's turn ends", () => {
    const fixing = item("running", [
      event("queued", "running", "dispatched"),
      event("running", "verifying", "turn_ended"),
      event("verifying", "queued", "restart", "findings"),
      event("queued", "running", "dispatched"),
    ]);
    expect(journey(fixing, undefined, undefined).headline).toBe("Fixing review comments");
    const checking = item("verifying", [
      ...fixing.timeline!,
      event("running", "verifying", "turn_ended"),
    ]);
    const value = journey(checking, undefined, undefined);
    expect(value.step).toBe("checking");
    expect(value.fixRounds).toBe(1);
  });

  test("an answer restarts implementation without a fix step", () => {
    const value = journey(
      item("running", [
        event("running", "awaiting_input", "blocking_question"),
        event("awaiting_input", "queued", "restart", "answer"),
        event("queued", "running", "dispatched"),
      ]),
      undefined,
      undefined,
    );
    expect(value.step).toBe("implementing");
    expect(journeyStepper(value)).not.toContain("Fix");
  });

  test("an exhausted Closeout waiting for a person sits on Checking as Needs you", () => {
    const value = journey(item("awaiting_input"), undefined, {
      attempt: 3,
      maxAttempts: 3,
      decision: "exhausted",
    });
    expect(value.step).toBe("checking");
    expect(value.tone).toBe("needs");
    expect(value.headline).toBe("Closeout exhausted");
  });

  test("a merge-queue re-check reads as Checking, not Waiting to merge", () => {
    const value = journey(item("merge_queue", accepted), undefined, {
      attempt: 2,
      maxAttempts: 3,
      decision: "running",
    });
    expect(value.step).toBe("checking");
    expect(value.reason).toBe("Closeout is verifying the work again before the merge.");
  });

  test("Waiting for CI is the fourth step and shows the time spent waiting", () => {
    const value = journey(
      { ...item("merge_queue", accepted), mergePhase: "ci" },
      undefined,
      undefined,
    );
    const html = journeyStepper(value, {
      ciWait: {
        head: "d7aed5e",
        checks: [],
        passed: 4,
        total: 6,
        startedAt: "2026-11-02T01:00:00Z",
      },
      generatedAt: "2026-11-02T01:09:59Z",
    });
    expect(
      [
        ...html.matchAll(/issue-step-label"><span aria-hidden="true">.*?<\/span><\/span>([^<]+)/g),
      ].map((match) => match[1]),
    ).toEqual(["Queued", "Working", "Closeout", "Waiting for CI", "Merge queue", "Merged"]);
    expect(html).toMatch(/aria-current="step"[^>]*>[^]*?Waiting for CI[^]*?4 of 6 checks · 9 min/);
    expect(value.reason).toBe(
      "Closeout accepted this head. Paws merges once the required checks pass.",
    );
  });

  test("the stepper marks earlier steps done, the current one, and a past fix round", () => {
    const subject = item("merge_queue", [
      event("queued", "running", "dispatched"),
      event("running", "verifying", "turn_ended"),
      event("verifying", "queued", "restart", "ci"),
      event("queued", "running", "dispatched"),
      event("running", "verifying", "turn_ended"),
      event("verifying", "merge_queue", "closeout_accepted"),
    ]);
    const value = journey({ ...subject, mergePhase: "queued" }, undefined, undefined);
    const html = journeyStepper(value, { queue: 2, timeline: subject.timeline ?? [] });
    expect(html).toContain("2 turns · 1 fix");
    expect(html).toContain("2 rounds");
    expect(html).toMatch(/aria-current="step"[^]*?Merge queue[^]*?position 2/);
    expect(html).toMatch(/class="run-step wait"[^]*?Merged/);
  });
});

describe("issue page sections", () => {
  test("Closeout shows its summary and collapsed passing checks", () => {
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: emptyCloseoutView(),
      ...pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" }),
    }).content;
    expect(html).toContain('aria-label="Issue progress"');
    expect(html).toContain("<h2>Closeout</h2>");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-action="toggle-check"');
  });

  test("a section holding a decision opens by itself", () => {
    const snapshot = withRuleResults(fullStatusFixture());
    snapshot.questions.push({
      ...snapshot.questions[0]!,
      id: "q-rule",
      itemId: "ENG-100",
      linkAsk: {
        kind: "rule",
        head: "91fd0c4aa1",
        title: "A rule broke on 91fd0c4 and needs your decision.",
        detail: "Rule api-contract broke.",
        link: "https://paws.example/status/issues/ENG-100#rule",
        bypass: { policyDigest: "sha256:0eadf4c1234", passed: [], checks: [] },
      },
    });
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: emptyCloseoutView(),
      ...pageData(snapshot, { view: "issues", id: "ENG-100" }),
    }).content;
    const rules = html.slice(html.indexOf('id="issue-closeout"'));
    expect(rules).toMatch(/data-item="rules:ENG-100"[^>]*aria-expanded="true"/);
    expect(rules).toContain("api-contract");
  });
});
