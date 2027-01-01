import { expect, test } from "bun:test";
import { fullStatusFixture, pageData, workStatus, workStep } from "../../test/fixtures";
import { emptyCloseoutView } from "./closeout";
import { render, issueHeader } from "./render";
import { issueProgress } from "./issue-tracker";

function scene() {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
  const detail = data.issue!;
  const run = detail.runs.find((r) => r.itemId === detail.issue.id)!;
  const closeout = emptyCloseoutView();
  detail.request = {
    description: "Keep <the brief> visible.",
    acceptanceCriteria: "- First\n- Second",
  };
  detail.questions = [];
  detail.issue.blockers = [];
  const draw = () =>
    render({
      ...data,
      phase: "ready",
      error: null,
      engineUrl: null,
      issueViewMode: "detailed",
      closeout,
    }).content as string;
  return { detail, run, closeout, draw };
}

test("a queued restart uses its own brief, folds on dispatch and respects a manual reopen for one run", () => {
  const { run, detail, closeout, draw } = scene();
  detail.issue.state = "queued";
  detail.issue.runId = null;
  const queued = draw();
  expect(queued).toContain('class="work-request" open');
  expect(queued).toContain("Keep &lt;the brief&gt; visible.");
  expect(queued).toContain("<li>First</li><li>Second</li>");
  expect(queued).not.toContain("Agent transcript");
  expect(queued).not.toContain("Hide details");
  expect(queued).not.toContain("issue-actions-menu");
  detail.issue.state = "planning";
  detail.issue.runId = run.id;
  expect(draw()).not.toContain('class="work-request" open');
  closeout.open["section\nissue-request:ENG-102:run:" + run.id] = true;
  detail.issue.state = "running";
  expect(draw()).toContain('class="work-request" open');
  expect(draw()).toContain('class="work-request" open');
  detail.issue.runId = run.id = "new-run";
  expect(draw()).not.toContain('class="work-request" open');
});

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

test("the header and the progress say what the status says", () => {
  const { detail } = scene();
  const { issue } = detail;
  const step = { run: null, id: "merge", title: "Merge the commit that passed", plugin: null };
  issue.status = workStatus({
    means: "waiting",
    code: "blocked",
    line: "Waiting for ENG-104",
    step,
  });
  issue.blockers = ["ENG-104"];
  expect(issueHeader(detail)).toEqual({
    ...{ tone: "mute", label: "Waiting" },
    detail: "Merge the commit that passed · Waiting for ENG-104",
  });
  expect(issueProgress(detail)).toContain("/issues/ENG-104");

  const act = { kind: "open-run", label: "Open the run", href: "/dashboard/workflows/runs/R1" };
  issue.status = workStatus({ means: "person", line: "Waiting for a decision", act });
  expect(issueProgress(detail)).toContain('href="/dashboard/workflows/runs/R1">Open the run<');
  issue.status = { ...issue.status, act: null };
  expect(issueProgress(detail)).not.toContain("Open the run");
  detail.issue.archivedAt = detail.generatedAt;
  expect(issueHeader(detail)).toEqual({ tone: "mute", label: "Archived" });
});

test("the issue page lists every step, those that run again and the rounds", () => {
  const { detail } = scene();
  detail.issue.status = workStatus({
    step: { run: "R1", id: "implement", title: "Build it", plugin: null },
  });
  detail.statusParts = {
    detail: null,
    steps: [
      workStep({
        ...{ id: "implement", title: "Build it", means: "working", line: "Running" },
        ...{ again: true, tries: { round: 2, most: 3 } },
      }),
      workStep({ id: "closeout", title: "Check and review it", again: true }),
      workStep({
        ...{ id: "note", title: "Tell the team", means: "failed", line: "Slack said no" },
        optional: true,
      }),
    ],
    rounds: [
      { cause: "findings", round: 1, most: 3, outcome: "fixed" },
      { cause: "ci", round: 2, most: 3, outcome: null },
    ],
  };
  const html = issueProgress(detail);
  expect(
    [...html.matchAll(/data-step="(\w+)" data-means="(\w+)"/g)].map((m) => m.slice(1)),
  ).toEqual([
    ["implement", "working"],
    ["closeout", "not_started"],
    ["note", "failed"],
  ]);
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  const words = text(html);
  expect(words).toContain("Build it Running again after the fix try 2 of 3");
  expect(words).toContain("Check and review it again after the fix");
  expect(words).toContain("Tell the team Slack said no the work goes on without it");
  expect(words).toContain("1 of 3 Closeout findings fixed 2 of 3 CI running");
});

test("merged work whose later step failed shows both", () => {
  const { detail } = scene();
  detail.issue.status = workStatus({
    ...{ means: "failed", code: "failed", line: "No such channel", outcome: "merged" },
    step: { run: "R1", id: "after", title: "Tell the team", plugin: "slack" },
  });
  expect(text(issueProgress(detail))).toContain("Tell the team · No such channel Merged");
});
