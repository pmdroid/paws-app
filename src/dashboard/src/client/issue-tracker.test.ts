import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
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

test("the issue header and progress distinguish a dependency, a busy slot, VM phases and a failed start", () => {
  const { detail } = scene();
  const item = detail.issue;
  item.state = "queued";
  item.runId = null;
  item.blockers = ["ENG-104"];
  expect(issueHeader(detail)).toEqual({ tone: "warn", label: "Blocked", detail: "ENG-104" });
  expect(issueProgress(detail, undefined, undefined, false)).toContain("/issues/ENG-104");
  item.blockers = [];
  for (const [phase, description] of [
    ["waiting", "Waiting for a slot"],
    ["creating", "Creating the VM"],
    ["booting", "Starting the VM"],
    ["connecting", "Connecting to the VM"],
    ["failed", "VM setup failed"],
  ] as const) {
    detail.issueVm = {
      provider: "test",
      providerLabel: "Test",
      phase,
      state: phase === "failed" ? "failed" : "creating",
      since: detail.generatedAt,
      detail: null,
    };
    const state = issueHeader(detail);
    expect(state.label).toBe(
      phase === "waiting" || phase === "failed" ? description : "Starting VM",
    );
    expect(issueProgress(detail, undefined, undefined, false)).toContain(description);
  }
});
