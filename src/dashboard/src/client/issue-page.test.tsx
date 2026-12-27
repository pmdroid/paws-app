import {
  openedView,
  fullStatusFixture,
  issueCiFixture,
  issueResource,
  pageData,
  type FullStatus,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  parseIssueDetailResponse,
  statusIntegrity,
  type IssueDetailResponse,
  type StatusCiCheck,
  type StatusIssueVm,
} from "../contract";
import { plainTask } from "./format";
import { render, timelineGroups } from "./render";
import { themedMarkup } from "./theme";

function redelegated(): FullStatus {
  const snapshot = fullStatusFixture();
  const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
  const run = snapshot.runs.find((entry) => entry.itemId === "ENG-101")!;
  item.session = {
    id: "6f1c2f4e-2a51-4c1e-9d8e-3c5b1f0a7e21",
    url: "https://linear.app/acme/issue/ENG-101#agent-session",
    shared: ["ENG-102"],
  };
  snapshot.items.push({
    ...item,
    state: "completed",
    runId: "r-101-earlier",
    pr: null,
    links: [],
    endedAt: "2026-10-09T20:40:00.000Z",
    session: { id: "earlier", url: "https://linear.app/acme/issue/ENG-101", shared: [] },
  });
  snapshot.runs.push({
    ...run,
    id: "r-101-earlier",
    attempts: ["r-101-earlier"],
    state: "done",
    startedAt: "2026-10-09T19:00:00.000Z",
    activity: [{ at: "2026-10-09T19:05:00.000Z", kind: "thought", text: "Earlier session turn." }],
  });
  const parsed = parseIssueDetailResponse(
    JSON.parse(JSON.stringify(issueResource(snapshot, "ENG-101"))),
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const detail = parsed.response;
  expect(statusIntegrity({ ...detail, items: [detail.issue, ...detail.earlierSessions] })).toEqual(
    [],
  );
  return snapshot;
}

function page(snapshot: FullStatus, id = "ENG-101"): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, { view: "issues", id }),
  }).content;
}

describe("issue page", () => {
  const ciCheck: StatusCiCheck = {
    name: "lint",
    state: "passed",
    startedAt: null,
    completedAt: null,
    url: null,
    logTail: null,
    logSource: null,
  };

  test("Waiting for CI displays the status glyph and the structured checks in API order", () => {
    const snapshot = fullStatusFixture();
    snapshot.generatedAt = "2026-10-09T21:14:00Z";
    snapshot.items.find((item) => item.id === "ENG-101")!.mergePhase = "ci";
    snapshot.mergeQueue[0]!.ciWait = {
      head: "d7aed5e0000",
      startedAt: "2026-10-09T21:05:00Z",
      passed: 1,
      total: 3,
      checks: [
        { ...ciCheck, required: true },
        {
          ...ciCheck,
          name: "tests",
          state: "running",
          required: true,
          startedAt: "2026-10-09T21:08:00Z",
        },
        {
          ...ciCheck,
          name: "knip",
          state: "running",
          required: false,
          url: "https://github.com/acme/app/runs/1",
        },
        { ...ciCheck, name: "preview", state: "skipped", required: false },
        { ...ciCheck, name: "typecheck", state: "failed", required: true },
      ],
    };
    const html = page(snapshot);
    const doc = new Window().document;
    doc.body.innerHTML = html;
    const badge = doc.querySelector(".issue-heading .issue-ci-status");
    expect(badge?.textContent).toBe("Waiting for CI");
    expect(badge?.querySelector('[data-issue-glyph="verifying"]')).not.toBeNull();
    const panel = doc.querySelector(".github-ci")!;
    expect(panel.querySelector("h2")?.textContent).toBe("GitHub CI on d7aed5e");
    expect(panel.textContent).toContain("Started 21:05 UTC");
    expect(
      [...panel.querySelectorAll(".github-ci-row")].map((row) =>
        [...row.children].slice(1).map((cell) => cell.textContent),
      ),
    ).toEqual([
      ["lint", "required", "Passed", ""],
      ["tests", "required", "Running · 6 min", ""],
      ["knip", "optional", "Queued", "Details"],
      ["preview", "optional", "Skipped", ""],
      ["typecheck", "required", "Failed", ""],
    ]);
    expect(panel.querySelector("a")?.getAttribute("href")).toBe(
      "https://github.com/acme/app/runs/1",
    );
    expect(html.indexOf('id="github-ci-heading"')).toBeLessThan(
      html.indexOf('id="issue-closeout"'),
    );
  });

  test("a CI fix shows the failed check and its escaped log with passing checks folded", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
    item.state = "running";
    item.timeline = [
      {
        kind: "restart",
        event: "restart",
        from: "merge_queue",
        to: "queued",
        reason: "ci",
        actor: null,
        at: snapshot.generatedAt,
      },
    ];
    snapshot.ciRounds = [
      {
        itemId: item.id,
        runId: null,
        round: 1,
        head: "8c41f02",
        next: "agent",
        fix: 1,
        fixLimit: 3,
        recordedAt: snapshot.generatedAt,
        checks: [
          ciCheck,
          { ...ciCheck, name: "tests", state: "failed", logTail: "Expected <ready>" },
        ],
      },
    ];
    const doc = new Window().document;
    doc.body.innerHTML = page(snapshot);
    expect(doc.querySelector('[data-ci-step="failed"]')?.textContent).toContain(
      "1 required check failed",
    );
    expect(doc.querySelector('[aria-current="step"]')?.textContent).toContain("Working");
    const panel = doc.querySelector(".github-ci");
    expect(panel?.textContent).toContain("Log excerpt sent to the agent");
    expect(panel?.querySelector("pre")?.innerHTML).toBe("Expected &lt;ready&gt;");
    expect(panel?.querySelector("summary")?.textContent).toContain("1 other check passed");
    expect(panel?.querySelector("summary")?.textContent).toContain("Show all");
    expect(panel?.querySelector("details")?.hasAttribute("open")).toBe(false);
  });

  function ciPage(ciRuns: IssueDetailResponse["ciRuns"], verdict = issueCiFixture().verdict) {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
    return render({
      ...data,
      phase: "ready",
      error: null,
      engineUrl: null,
      issue: { ...data.issue!, ciRuns, verdicts: [verdict] },
    }).content;
  }

  test("CI shows failed candidate jobs and the first five tests per job", () => {
    const { ciRuns } = issueCiFixture();
    ciRuns[0]!.failedJobs[0]!.tests.push(
      ...[3, 4, 5, 6].map((number) => ({ name: `Failure #${number}`, location: null })),
    );
    const html = ciPage(ciRuns);
    for (const value of [
      'id="issue-ci-heading">CI',
      "Failed",
      "Candidate",
      "b7e21aa</code>",
      "Attempt 2",
      "Completed <time",
      "/actions/runs/81/attempts/2",
      "test (2/6)",
      "retries a failed upload",
      "test/export-worker.test.ts:124",
      "Failure #5",
    ])
      expect(html).toContain(value);
    expect(html).not.toContain("Failure #6");
  });

  test("CI shows running pull requests with their start time and hides when empty", () => {
    const running = issueCiFixture().ciRuns[1]!;
    const html = ciPage([running]);
    expect(html).toContain(">Running</span>");
    expect(html).toContain("Pull request</span>");
    expect(html).toContain(`Started <time datetime="${running.updatedAt}"`);
    for (const runs of [[], undefined]) expect(ciPage(runs)).not.toContain("issue-ci-heading");
  });

  test("Closeout hints only for a pending test check and a failed run on its head", () => {
    const { ciRuns, verdict } = issueCiFixture();
    const hint = "CI already failed on this head, see CI below.";
    expect(ciPage(ciRuns, verdict)).toContain(hint);
    expect(ciPage(ciRuns.slice(1), verdict)).not.toContain(hint);
    expect(ciPage(ciRuns, { ...verdict, headSha: "a".repeat(40) })).not.toContain(hint);
    expect(
      ciPage(ciRuns, { ...verdict, checks: [{ ...verdict.checks[0]!, id: "lint" }] }),
    ).not.toContain(hint);
    expect(
      ciPage(ciRuns, { ...verdict, checks: [{ ...verdict.checks[0]!, state: "running" }] }),
    ).not.toContain(hint);
  });

  test("desktop: state, project, runner and agent, then the timeline and the pull request", () => {
    const html = page(redelegated());
    const rail = html.slice(html.indexOf('<aside class="issue-rail '));
    for (const fact of ["acme/platform", "Runner", "Linear session", "Started"])
      expect(rail).toContain(fact);
    expect(html).not.toContain('<span class="tag">agent: ');
    expect(html).toContain('id="activity-heading">History</h2>');
    expect(html).toContain('id="results-pull">Pull request</h2>');
    expect(html).toContain('shared with <a href="/issues/ENG-102">ENG-102</a>');
    expect(html.match(/<article /g)).toHaveLength(1);
  });

  function runnerProperty(issueVm: StatusIssueVm) {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
    const parsed = parseIssueDetailResponse({
      ...data.issue,
      generatedAt: "2026-12-07T01:00:00Z",
      issueVm,
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const html = render({
      ...data,
      phase: "ready",
      error: null,
      engineUrl: null,
      issue: parsed.response,
    }).content;
    const root = new Window().document.createElement("main");
    root.innerHTML = renderToStaticMarkup(createElement(Fragment, null, themedMarkup(html)));
    const runner = [...root.querySelectorAll(".issue-rail dt")].find(
      (term) => term.textContent === "Runner",
    );
    return runner!.nextElementSibling!;
  }

  test.each([
    [
      { name: "docs", preset: "cheap", reasons: ["only docs paths"], reviewSkipped: false },
      "docs (preset cheap)only docs paths",
    ],
    [{ none: "no rule matched" }, "none — no rule matched"],
    [
      {
        name: "docs",
        preset: "cheap",
        reasons: [],
        reviewSkipped: false,
        restarted: { on: "Claude opus", reason: "scope exceeded" },
      },
      "docs, then restarted on Claude opus: scope exceeded",
    ],
    [
      { name: "ui", preset: "cheap", reasons: [], reviewSkipped: true },
      "ui (preset cheap)Independent review skipped when the change fits the route",
    ],
  ] as const)("the Route property renders %j", (route, text) => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
    const parsed = parseIssueDetailResponse(
      JSON.parse(
        JSON.stringify({ ...data.issue, runs: data.issue!.runs.map((run) => ({ ...run, route })) }),
      ),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const html = render({
      ...data,
      phase: "ready",
      error: null,
      engineUrl: null,
      issue: parsed.response,
    }).content;
    const root = new Window().document.createElement("main");
    root.innerHTML = renderToStaticMarkup(createElement(Fragment, null, themedMarkup(html)));
    const term = [...root.querySelectorAll(".issue-rail dt")].find(
      (entry) => entry.textContent === "Route",
    );
    expect(term?.nextElementSibling?.textContent).toBe(text);
  });

  test("no Route property for a run without a route", () => {
    expect(page(fullStatusFixture())).not.toContain("<dt>Route</dt>");
  });

  test.each([
    ["waiting", "Waiting", "queued"],
    ["requested", "Requested", "running"],
    ["creating", "Creating", "running"],
    ["securing", "Checking network protection", "running"],
    ["booting", "Starting VM", "running"],
    ["installing", "Installing runner", "running"],
    ["connecting", "Connecting", "running"],
    ["online", "Online", "queued"],
    ["ready", "Ready", "running"],
    ["waking", "Waking", "running"],
    ["sleeping", "Going to sleep", "running"],
    ["asleep", "Asleep", "stopped"],
    ["failed", "Failed", "human"],
    ["removing", "Removing", "verifying"],
  ] as const)("the Runner property shows the %s phase, tone and age", (phase, label, tone) => {
    const runner = runnerProperty({
      ...(phase === "waiting"
        ? { provider: "unknown" }
        : { provider: "acme-vm", providerLabel: "Acme VMs" }),
      state: "creating",
      phase,
      since: "2026-12-07T00:58:40Z",
      detail: null,
    });
    const name = phase === "waiting" ? "Issue VM" : "Issue VM (Acme VMs)";
    expect(runner.textContent?.trim()).toBe(`${name} · ${label} · 1m 20s`);
    expect(runner.querySelector(`.ds-glyph-${tone}`)).not.toBeNull();
    expect(runner.querySelector("p")).toBeNull();
  });

  test.each([
    ["waiting", "Waiting for a free slot on a VM host"],
    ["online", "Its issue VM is online: checking the agent's models."],
    ["securing", "Waiting for <provider> to confirm network protection."],
    ["failed", "Installation failed: <script>alert(1)</script>"],
  ] as const)("the Runner property shows %s detail on a second line as text", (phase, detail) => {
    const runner = runnerProperty({
      provider: "host",
      state: "creating",
      phase,
      since: "2026-12-07T00:58:40Z",
      detail,
    });
    expect(runner.querySelector("p.muted")?.textContent).toBe(detail);
    expect(runner.querySelector("script")).toBeNull();
  });

  test("the Runner property keeps the state-only display for an older response", () => {
    const runner = runnerProperty({
      provider: "acme-vm",
      providerLabel: "Acme VMs",
      state: "awake",
    });
    expect(runner.innerHTML).toBe("Issue VM (Acme VMs) · Running");
  });

  test("History lists the events that matter and folds every event behind one disclosure", () => {
    const snapshot = fullStatusFixture();
    snapshot.ciRounds = [
      {
        itemId: "ENG-101",
        runId: null,
        round: 1,
        head: "a".repeat(40),
        next: "agent",
        fix: 1,
        fixLimit: 3,
        recordedAt: snapshot.generatedAt,
        checks: [
          {
            name: "lint",
            state: "failed",
            url: "https://github.com/acme/app/runs/1",
            startedAt: null,
            completedAt: null,
            logTail: null,
            logSource: null,
          },
        ],
      },
    ];
    const html = page(snapshot);
    const history = html.slice(
      html.indexOf('aria-label="History"'),
      html.indexOf("</section>", html.indexOf('aria-label="History"')),
    );
    const list = history.slice(0, history.indexOf("data-action"));
    const text = list.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text).toContain("Started");
    expect(text).toContain("Closeout round 1: sent back for Closeout findings");
    expect(text).toContain("Closeout round 2: accepted");
    expect(text).toContain("Opened pull request #479");
    expect(history.slice(0, history.indexOf("</h2>") + 300)).toContain(">Transcript</a>");
    expect(history).toMatch(/<b>Every event \(\d+\)<\/b>/);
    expect(history).toContain('data-log="activity-r-101"');
    expect(history).toContain('href="https://github.com/acme/app/runs/1"');
    expect(html).not.toContain('aria-label="Fix rounds"');
    expect(html).not.toContain('aria-label="Timeline"');
    const closed = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: openedView({ "section\nhistory:ENG-101": false }),
      ...pageData(snapshot, { view: "issues", id: "ENG-101" }),
    }).content;
    expect(closed).toContain("Closeout round 2: accepted");
    expect(closed).not.toContain('data-log="activity-r-101"');
  });

  test("the agent check section is absent when there are no recorded checks", () => {
    const snapshot = fullStatusFixture();
    for (const id of ["ENG-102", "ENG-101"]) {
      const html = page(snapshot, id);
      expect(html).not.toContain("Checks in the agent's turn");
      expect(html).toContain("Working");
    }
    expect(page(snapshot, "ENG-101")).toContain('aria-label="Closeout"');
  });

  test("agent check rows and the waiting status follow the latest refresh", () => {
    const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
    const running = {
      id: "test",
      state: "running",
      startedAt: "2026-12-05T22:12:00Z",
      finishedAt: null,
      attempt: 2,
      detail: null,
    } as const;
    const failed = {
      ...running,
      id: "lint",
      state: "failed",
      finishedAt: "2026-12-05T22:14:00Z",
      attempt: 1,
      detail: "Unexpected <token>",
    } as const;
    const draw = (
      agentChecks: IssueDetailResponse["agentChecks"],
      generatedAt = "2026-12-05T22:43:00Z",
      state: IssueDetailResponse["issue"]["state"] = "running",
    ) =>
      render({
        ...data,
        phase: "ready",
        error: null,
        engineUrl: null,
        issue: { ...data.issue!, generatedAt, agentChecks, issue: { ...data.issue!.issue, state } },
      }).content;
    const html = draw([running, failed]);
    const section = html.slice(html.indexOf('id="issue-closeout"'));
    expect(section).toContain("Checks in the agent's turn");
    expect(section).toContain("<code>test</code> · running for 31 min");
    expect(section).toContain(
      'started <time datetime="2026-12-05T22:12:00Z">22:12 UTC</time> · attempt 2',
    );
    expect(section).toContain("<code>lint</code> · failed");
    expect(section).toContain("Unexpected &lt;token&gt;");
    expect(html.slice(0, html.indexOf("</header>"))).toContain("Waiting for test (31 min)");
    expect(draw([running], "2026-12-05T22:44:00Z")).toContain("Waiting for test (32 min)");
    expect(draw([failed])).not.toContain("Waiting for test");
    expect(draw([running], undefined, "verifying")).not.toContain("Waiting for test");
  });

  test("390 px: facts and merge steps wrap instead of widening the page", () => {
    const html = renderToStaticMarkup(
      createElement(Fragment, null, themedMarkup(page(redelegated()))),
    );
    expect(html).toContain('class="issue-rail ');
    expect(html).not.toMatch(/(?:^|[\s"])(?:min-)?w-\[\d/);
    expect(html).not.toMatch(/style="[^"]*width:\s*\d{3,}px/);
  });

  test("an issue with an earlier ended attempt renders only the current attempt", () => {
    const html = page(redelegated());
    expect(html.match(/<article /g)).toHaveLength(1);
    expect(html).toContain('href="https://linear.app/acme/issue/ENG-101#agent-session"');
    expect(html).not.toContain("earlier-attempt");
    expect(html).not.toContain("Earlier attempt");
    expect(html).not.toContain("Earlier session turn.");
    expect(html).not.toContain("r-101-earlier");
  });

  test("the item timeline lists every state change from the fake, the restart with its reason", () => {
    const parsed = parseIssueDetailResponse(
      JSON.parse(JSON.stringify(issueResource(fullStatusFixture(), "ENG-101"))),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const html = render({
      route: { view: "issues", id: "ENG-101" },
      phase: "ready",
      issue: parsed.response,
      error: null,
      engineUrl: null,
      closeout: openedView({ "section\ndetails:ENG-101": true }),
    }).content;
    const section = html.slice(html.indexOf('id="item-timeline-heading"'));
    expect(section).toContain(">State changes</h3>");
    const entries = section.slice(0, section.indexOf("</ol>")).match(/<li /g);
    expect(entries).toHaveLength(6);
    expect(section).toContain(
      'restart <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> Queued</span></p>',
    );
    expect(section).toContain("Back to the agent for Closeout findings.");
    expect(section).toContain(
      '<li data-kind="restart"><span class="timeline-dot" data-state="queued"',
    );
    expect(section).toContain(
      'closeout accepted <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> In merge queue</span>',
    );
    expect(html.indexOf('id="results-pull"')).toBeLessThan(html.indexOf("item-timeline-heading"));
  });

  test("Every event holds the facts, a dotted state timeline and the run setup as panels", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
    const run = snapshot.runs.find((entry) => entry.itemId === "ENG-101")!;
    const step = (at: string, from: string, to: string, event: string) => ({
      at,
      from,
      to,
      event,
      kind: "transition" as const,
      reason: null,
      actor: null,
    });
    item.timeline = [
      step("2026-10-09T20:58:00.000Z", "queued", "running", "dispatched"),
      ...[1, 2].flatMap((n) => [
        step(`2026-10-09T21:0${n}:00.000Z`, "running", "recovering", "runner_lost"),
        step(`2026-10-09T21:0${n}:30.000Z`, "recovering", "running", "recovered"),
      ]),
    ];
    item.linearRequests = 7;
    run.setup = {
      skills: [{ name: "impeccable", version: "2.4.1", installing: false }],
      hooks: [],
    };
    const closed = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: openedView({ "section\nhistory:ENG-101": false }),
      ...pageData(snapshot, { view: "issues", id: "ENG-101" }),
    }).content;
    expect(closed).not.toContain('aria-label="Run details"');
    expect(closed).not.toContain('class="run-details"');
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: openedView({ "section\nhistory:ENG-101": true }),
      ...pageData(snapshot, { view: "issues", id: "ENG-101" }),
    }).content;
    const body = html.slice(html.indexOf('<div class="run-details">'));
    expect(body.indexOf('<dl class="issue-facts-grid">')).toBe(25);
    expect(body.indexOf("item-timeline")).toBeLessThan(body.indexOf('class="run-setup"'));
    expect(body).toContain('<span class="timeline-dot" data-state="running" aria-hidden="true">');
    expect(body).toContain(
      '<li data-kind="loop"><span class="timeline-dot" data-state="recovering" aria-hidden="true">',
    );
    expect(body).toContain('<span class="tag">2 times</span>');
    expect(body).toContain(
      '<p class="timeline-meta mono muted text-muted-foreground"><time datetime="2026-10-09T21:01:00.000Z"',
    );
    expect(body).toMatch(/runner lost .*recovering.* · recovered .*Running/);
  });

  test("the header shows the state badge and project chip, and opens Linear and GitHub", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
    item.project = { id: "p1", name: "Exports" };
    item.links = [
      { label: "Docs", href: "https://docs.example.com/exports" },
      { label: "Linear", href: "https://linear.app/acme/issue/ENG-101" },
    ];
    item.pr = { number: 479, url: "https://github.com/acme/platform/pull/479" };
    const html = page(snapshot);
    const header = html.slice(
      html.indexOf('<header class="issue-heading'),
      html.indexOf("</header>"),
    );
    expect(header).toContain("In merge queue");
    expect(header).not.toContain(">merge_queue<");
    expect(html).toContain("<dt>Project</dt><dd>Exports</dd>");
    expect(header).toContain('data-issue-key="o" href="https://linear.app/acme/issue/ENG-101"');
    expect(header).toContain('data-issue-key="p" href="https://github.com/acme/platform/pull/479"');
    expect(header).toContain("Open PR #479");
    expect(html).toContain(">Docs</a>");

    item.links = [{ label: "Docs", href: "https://docs.example.com/exports" }];
    item.pr = null;
    const bare = page(snapshot);
    expect(bare).not.toContain("Open in Linear");
    expect(bare).not.toContain("Open PR");
  });

  test("an item without recorded state changes has no item timeline", () => {
    expect(page(fullStatusFixture(), "ENG-102")).not.toContain("item-timeline");
  });

  test("state changes that bounce between two states fold into one line with a count", () => {
    const event = (at: string, from: string, to: string, name: string) => ({
      at,
      from,
      to,
      event: name,
      kind: "transition" as const,
      reason: null,
      actor: null,
    });
    const bounce = [1, 2, 3].flatMap((n) => [
      event(`2026-10-28T13:0${n}:00.000Z`, "running", "recovering", "lease_expired"),
      event(`2026-10-28T13:0${n}:30.000Z`, "recovering", "running", "recovered"),
    ]);
    const groups = timelineGroups([
      event("2026-10-28T12:52:00.000Z", "queued", "running", "dispatched"),
      ...bounce,
      event("2026-10-28T14:50:00.000Z", "running", "verifying", "turn_ended"),
    ]);
    expect(groups.map((group) => group.length)).toEqual([1, 6, 1]);
  });

  test("renders from the item detail alone, with no list snapshot", () => {
    const parsed = parseIssueDetailResponse(
      JSON.parse(
        JSON.stringify({ ...issueResource(redelegated(), "ENG-101"), blocks: ["ENG-105"] }),
      ),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    const html = render({
      route: { view: "issues", id: "ENG-101" },
      phase: "ready",
      issue: parsed.response,
      error: null,
      engineUrl: null,
      closeout: openedView(),
    }).content;
    expect(html).toContain('<article class="issue-page">');
    expect(html).toContain('id="activity-heading">History</h2>');
    expect(html).not.toContain("Earlier attempt");
    expect(html).toContain('<dt>Blocks</dt><dd><a href="/issues/ENG-105">ENG-105</a>');
    expect(html).toContain('aria-label="Closeout"');
    const other = render({
      route: { view: "issues", id: "ENG-102" },
      phase: "ready",
      issue: parsed.response,
      error: null,
      engineUrl: null,
    }).content;
    expect(other).not.toContain("issue-page");
  });

  test("an item whose job failed on a full disk names the disk at the top of the page", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-101")!;
    item.hostDiskFull = "Paws's host is out of disk space (/tmp, 12 MB left)";
    const html = page(snapshot);
    expect(html).toContain("data-host-disk-full");
    expect(html).toContain("Paws&#39;s host is out of disk space (/tmp, 12 MB left)");
    expect(page(fullStatusFixture())).not.toContain("data-host-disk-full");
  });

  test("Results: absent before a pull request or follow-up, then line lists and merge notices", () => {
    const detailPage = (
      id: string,
      followUps: IssueDetailResponse["followUps"] = [],
      issue: Partial<IssueDetailResponse["issue"]> = {},
    ) => {
      const snapshot = fullStatusFixture();
      snapshot.mergeQueue[0]!.ciWait = {
        head: null,
        startedAt: null,
        checks: [],
        passed: 4,
        total: 6,
      };
      snapshot.mergeQueue[0]!.detail = "CI 1 of 3 checks done.";
      const detail = issueResource(snapshot, id);
      return render({
        route: { view: "issues", id },
        phase: "ready",
        issue: { ...detail, issue: { ...detail.issue, ...issue }, followUps },
        error: null,
        engineUrl: null,
        closeout: openedView(),
      }).content;
    };
    expect(detailPage("ENG-104")).not.toContain('aria-label="Results"');

    const open = detailPage(
      "ENG-101",
      [
        {
          identifier: "ENG-120",
          title: "Retry exports",
          path: "/dashboard/issues/ENG-120",
          state: "running",
          started: true,
          url: null,
          pull: { number: 481, url: "https://github.com/acme/platform/pull/481", state: "open" },
        },
        {
          identifier: "ENG-121",
          title: "Document exports",
          url: "https://linear.app/acme/issue/ENG-121",
          started: false,
        },
      ],
      {
        mergeQueue: { repository: "acme/platform", position: 2, total: 2, ahead: "ENG-99" },
        githubQueue: {
          position: 2,
          state: "AWAITING_CHECKS",
          line: "Second in the acme/platform GitHub merge queue, waiting for checks.",
        },
      },
    );
    const results = open.slice(
      open.indexOf('aria-label="Results"'),
      open.indexOf('class="issue-line-section history-section"'),
    );
    expect(results).toContain('id="results-pull">Pull request</h2>');
    expect(results).toContain('href="https://github.com/acme/platform/pull/479"');
    expect(results).toContain("CI 4 of 6");
    expect(results).not.toContain("Waiting to merge.");
    expect(results).toMatch(/data-result-pull[^]*class="merge-steps/);
    expect(open).toContain("Second in the acme/platform queue");
    expect(open).toContain("Second in the acme/platform GitHub merge queue, waiting for checks.");
    const rows = results.match(/<li[^>]*data-follow-up>.*?<\/li>/g)!;
    expect(rows[0]).toContain(
      '<a href="/issues/ENG-120"><span class="lin-id">ENG-120</span> Retry exports</a>',
    );
    expect(rows[0]).toMatch(
      /href="https:\/\/github\.com\/acme\/platform\/pull\/481"[^>]*data-follow-up-pull><span class="lin-id">#481<\/span><\/a><span class="st open">open<\/span>/,
    );
    expect(rows[1]).toContain("In Linear, not handed to Paws");
    expect(rows[1]).not.toContain("data-follow-up-pull");
    expect(open).not.toContain('aria-label="Pull request and merge"');

    const merged = detailPage("ENG-99");
    expect(merged).toContain("Merged");
    expect(merged).toContain("Merged.");
    expect(merged).not.toContain("data-result-follow-ups");
    expect(merged).not.toContain("md:grid-cols-2");

    const followUpsOnly = detailPage("ENG-104", [{ identifier: "ENG-122" }]);
    expect(followUpsOnly).toContain('aria-label="Results"');
    expect(followUpsOnly).not.toContain("data-result-pull");
  });

  test("an internal path id reads as the issue identifier", () => {
    expect(plainTask("Task: PAS-367-01M5NDWPQZ0JQ91E1MFMVEY6EP")).toBe("Task: PAS-367");
    expect(plainTask("PAS-367 and PAS-3670")).toBe("PAS-367 and PAS-3670");
  });
});

test("Closeout renders a single summary, passing check chips and the pull request link", () => {
  const html = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" }),
  }).content;
  const rendered = renderToStaticMarkup(createElement(Fragment, null, themedMarkup(html)));
  const section = rendered.slice(
    rendered.indexOf('id="issue-closeout"'),
    rendered.indexOf('aria-label="Results"'),
  );
  expect(section.match(/data-closeout-summary/g)).toHaveLength(1);
  expect(section).toMatch(/data-check="typecheck" aria-expanded="false"/);
  expect(section).toContain(">PR #479</a>");
  expect(section).not.toContain('class="closeout-result');
});

test("the issue layout puts Closeout next to the outcome and keeps merge and PR in the rail", () => {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-101" });
  const html = render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    issueViewMode: "detailed",
  }).content;
  const doc = new Window().document;
  doc.body.innerHTML = html;
  const main = doc.querySelector('[data-issue-slot="main"]')!;
  const rail = doc.querySelector('[data-issue-slot="rail"]')!;
  const outcome = main.querySelector("#issue-outcome");
  expect(outcome?.getAttribute("data-outcome")).toBeTruthy();
  expect(outcome?.querySelector("h2 [data-issue-glyph]")).not.toBeNull();
  expect(rail.querySelector("#issue-closeout")).toBeNull();
  expect(main.querySelector("#issue-merge-progress")).toBeNull();
  expect(main.querySelector("[data-result-pull]")).toBeNull();
  expect(doc.querySelector('[data-issue-slot="next"]')?.innerHTML).toBe("");
  const closeout = main.querySelector("#issue-closeout");
  expect(closeout?.querySelector("h2")?.textContent).toMatch(/^Closeout checks/);
  expect(closeout?.querySelectorAll("details.issue-fold > summary").length).toBeGreaterThan(0);
  expect(rail.querySelector("#issue-pr-heading")?.textContent).toBe("Pull request #479");
  expect(rail.textContent).toContain("Source");
});
