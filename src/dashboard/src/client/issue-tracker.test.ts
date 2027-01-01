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

test("the issue brief stays visible while queued, during work and after a restart", () => {
  const { run, detail, draw } = scene();
  detail.issue.state = "queued";
  detail.issue.runId = null;
  const queued = draw();
  expect(queued).toContain('<section class="work-request"');
  expect(queued).not.toContain(">Issue description<");
  expect(queued).toContain("Keep &lt;the brief&gt; visible.");
  expect(queued).toContain("<li>First</li><li>Second</li>");
  expect(queued).not.toContain("Agent transcript");
  expect(queued).not.toContain("Hide details");
  expect(queued).not.toContain("issue-actions-menu");
  detail.issue.state = "planning";
  detail.issue.runId = run.id;
  expect(draw()).toContain('id="issue-description"');
  detail.issue.state = "running";
  expect(draw()).toContain('<section class="work-request"');
  detail.issue.runId = run.id = "new-run";
  expect(draw()).toContain("Keep &lt;the brief&gt; visible.");
});

test("description headings, lists and inline code stay readable and escape HTML", () => {
  const { detail, draw } = scene();
  detail.request!.description = "## Behavior\n\n* Check `<tag>`\n* Keep <script> as text";
  const html = draw();
  expect(html).toContain("<h3>Behavior</h3>");
  expect(html).toContain("<li>Check <code>&lt;tag&gt;</code></li>");
  expect(html).toContain("<li>Keep &lt;script&gt; as text</li>");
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

test("setup steps show immediately, then leave the issue once the agent starts", () => {
  const { detail, run, draw } = scene();
  detail.issue.state = "queued";
  detail.issue.runId = null;
  detail.issueVm = {
    provider: "test",
    state: "creating",
    phase: "creating",
    since: detail.generatedAt,
    detail: null,
  };
  const attempt = {
    attempt: 1,
    provider: "test",
    state: "creating" as const,
    runner: null,
    host: null,
    requestedAt: detail.generatedAt,
    createdAt: null,
    packagesAt: null,
    runnerInstallAt: null,
    runnerOnlineAt: null,
    endedAt: null,
    failure: null,
  };
  detail.issueVmAttempts = [attempt];
  const preparing = draw();
  expect(preparing).toContain('data-issue-vm-setup="active"');
  expect(preparing).toContain('data-vm-step-state="current"');
  expect(preparing.indexOf("Issue VM setup")).toBeLessThan(
    preparing.indexOf('id="issue-description"'),
  );
  detail.issueVm = { ...detail.issueVm, state: "failed", phase: "failed" };
  detail.issueVmAttempts = [
    {
      ...attempt,
      state: "failed",
      endedAt: detail.generatedAt,
      failure: "Could not start the machine",
    },
  ];
  expect(draw()).toContain("Could not start the machine");
  detail.issue.state = "running";
  detail.issue.runId = run.id;
  detail.issueVm = { ...detail.issueVm, state: "awake", phase: "ready" };
  detail.issueVmAttempts.push({
    ...attempt,
    attempt: 2,
    state: "awake",
    runnerOnlineAt: run.startedAt,
  });
  expect(draw()).not.toContain("Issue VM setup");
  delete detail.issueVm;
  detail.issueVmAttempts = [{ ...attempt, state: "deleted", endedAt: detail.generatedAt }];
  expect(draw()).not.toContain("Issue VM setup");
});
