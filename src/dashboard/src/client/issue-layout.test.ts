import { expect, test } from "bun:test";
import { fullStatusFixture, issueResource } from "../../test/fixtures";
import { shown } from "../../test/place";
import { phaseTab } from "./issue-layout";
import { runMilestones } from "./run-summary";
import { checkOutput, outputLines, preferredStream, testProgress } from "./check-output";

test("the automatic tab follows active work without hiding questions or VM preparation", () => {
  const data = issueResource(fullStatusFixture(), "ENG-102");
  data.questions = [];
  data.agentChecks = [];
  const issue = data.issue;
  expect(phaseTab(data)).toBe("transcript");
  issue.doing = { kind: "vm", runners: [], since: null };
  expect(phaseTab(data)).toBe("issue");
  delete issue.doing;
  Object.assign(issue, shown("closeout"));
  expect(phaseTab(data)).toBe("checks");
  data.questions.push({ ...fullStatusFixture().questions[0]!, itemId: issue.id, answerable: true });
  expect(phaseTab(data)).toBe("issue");
  data.questions = [];
  Object.assign(issue, shown("cancelled"));
  expect(phaseTab(data)).toBe("history");
  Object.assign(issue, shown("merged"));
  data.evidence = [];
  expect(phaseTab(data)).toBe("issue");
});
test("a merge repair opens on the issue until the agent finishes the repair turn", () => {
  for (const reason of ["conflict", "ci"] as const) {
    const data = issueResource(fullStatusFixture(), "ENG-102");
    data.questions = [];
    data.agentChecks = [];
    const at = data.generatedAt;
    data.statusParts.rounds = [{ cause: reason, round: 1, most: 3, outcome: null }];
    data.issue.timeline = [
      {
        at,
        kind: "restart",
        event: "restart",
        from: "delivery",
        to: "slot",
        reason,
        actor: null,
      },
      {
        at,
        kind: "transition",
        event: "dispatched",
        from: "slot",
        to: "agent",
        reason: null,
        actor: null,
      },
    ];
    expect(phaseTab(data)).toBe("issue");
    expect(runMilestones(data, data.runs[0])).toContain(reason === "ci" ? "CI" : "Merge conflict");
    data.statusParts.rounds[0]!.outcome = "fixed";
    data.issue.timeline!.push({
      at,
      kind: "transition",
      event: "turn_ended",
      from: "agent",
      to: "closeout",
      reason: null,
      actor: null,
    });
    expect(phaseTab(data)).toBe("transcript");
  }
});

test("consecutive review retries share a milestone without losing an activity or its round", () => {
  const data = issueResource(fullStatusFixture(), "ENG-101");
  const timeline = data.issue.timeline!;
  timeline.splice(5, 0, { ...timeline[2]!, at: "2026-10-09T21:59:00.000Z" });
  const run = data.runs.find((r) => r.id === data.issue.runId)!;
  run.activity = [{ kind: "tool", at: "2026-10-09T21:57:00.000Z", text: "Archive <export>" }];
  const html = runMilestones(data, run);
  expect(html.match(/data-step="review"/g)).toHaveLength(1);
  expect(html).toContain("Closeout rounds 1–2");
  expect(html).toContain("Closeout round 3");
  expect(html.match(/Archive &lt;export&gt;/g)).toHaveLength(1);
  expect(html.indexOf("Round 2 ·")).toBeLessThan(html.indexOf("Round 1 ·"));
});
test("a live tail only reports numeric progress for an explicit valid count", () => {
  expect(testProgress("✓ one\n✓ two")).toBe("");
  expect(testProgress("5 of 2 tests complete")).toBe("");
  expect(testProgress("0 of 0 tests complete")).toBe("");
  expect(testProgress("1 of 2 tests complete\n2 of 2 tests complete")).toContain("100%");
  expect(checkOutput("stream", "<script>log</script>", "test", true)).toContain(
    "&lt;script&gt;log&lt;/script&gt;",
  );
});

test("the log selector counts complete and partial lines and prefers the failing stream", () => {
  const streams = {
    stdout: "suite started\r\n",
    stderr: "one\n\u001b[31mFAIL\u001b[0m broken assertion",
  };
  expect(outputLines("")).toBe(0);
  expect(outputLines(streams.stdout)).toBe(1);
  expect(outputLines(streams.stderr)).toBe(2);
  expect(preferredStream(streams, true)).toBe("stderr");
  expect(preferredStream(streams, false)).toBe("stdout");
  expect(preferredStream({ ...streams, stdout: "FAIL same assertion" }, true)).toBe("stdout");
  expect(preferredStream({ stdout: "", stderr: "warning" }, false)).toBe("stderr");
});
