import { bundledAgents, showAgents } from "../../../../test/installed-agents-fixture";
import {
  openedView,
  fullStatusFixture,
  mergeQueueOf,
  pageData,
  type FullStatus,
} from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  issueFilterFromSearch,
  issueFilterSearch,
  issueRowMatches,
  NO_PROJECT_FILTER,
  render,
  type RenderModel,
} from "./render";
import { parseRoute, routeHref } from "./route";
import { checkKey } from "./closeout";
import { clock24, esc } from "./format";

function model(
  patch: Omit<Partial<RenderModel>, "snapshot"> & { snapshot?: FullStatus | null } = {},
): RenderModel {
  const { snapshot = fullStatusFixture(), route = { view: "overview" }, ...rest } = patch;
  return {
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...rest,
    ...(snapshot === null ? { route, snapshot: null } : pageData(snapshot, route)),
  };
}

function tallies(html: string): number[] {
  return [...html.matchAll(/data-overview-count="[^"]+">(\d+)</g)].map((match) => Number(match[1]));
}

function overviewIds(html: string): string[] {
  return [...html.matchAll(/data-overview-open="([^"]+)"/g)].map((match) => match[1]!);
}

function overviewRow(html: string, id: string): string {
  return html
    .slice(
      html.lastIndexOf('class="ds-row overview-grid"', html.indexOf(`data-overview-open="${id}"`)),
    )
    .split("</div></div></div>")[0]!;
}

describe("status views", () => {
  test("overview follows only the current run after recovery and lists queued work", () => {
    const snapshot = fullStatusFixture();
    const run = snapshot.runs[0];
    const item = snapshot.items.find((entry) => entry.id === run?.itemId);
    if (!run || !item) throw new Error("missing fixture");
    item.state = "running";
    item.runId = "current-run";
    item.blockers = [];
    snapshot.items = [item];
    snapshot.runs = [
      { ...run, id: "old-run", state: "done" },
      { ...run, id: "current-run", state: "running" },
    ];
    snapshot.questions = [];
    snapshot.verdicts = [];
    snapshot.mergeQueue = [];
    const running = render(model({ snapshot })).content;
    expect(running).toContain(`href="/issues/${item.id}"`);
    expect(running).not.toContain('href="/runs/');
    expect(overviewRow(running, item.id)).toContain('aria-label="Running"');
    expect(tallies(running)).toEqual([0, 1, 0, 0, 0]);
    item.state = "queued";
    item.runId = null;
    const queued = render(model({ snapshot })).content;
    expect(tallies(queued)).toEqual([0, 0, 0, 1, 0]);
    expect(queued).toContain("Waiting to start");
    expect(queued).toContain('href="/issues"');
    expect(queued).not.toContain('href="/runs/old-run"');
    expect(queued).not.toContain('href="/runs/current-run"');
  });

  test("terminal closeout outcomes override a stale verifying run in both views", () => {
    for (const decision of ["blocked", "exhausted"] as const) {
      const snapshot = fullStatusFixture();
      const verdict = snapshot.verdicts[0];
      const item = snapshot.items.find((entry) => entry.id === verdict?.itemId);
      const run = snapshot.runs.find((entry) => entry.itemId === item?.id);
      if (!verdict || !item || !run) throw new Error("missing fixture");
      verdict.decision = decision;
      item.state = "awaiting_input";
      run.state = "verifying";
      const html = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
      expect(html).toContain("<h2>Closeout</h2>");
      expect(html).toContain("Closeout needs a decision");
      expect(html).not.toContain("Closeout is verifying this candidate.");
    }
  });
  test("stopped work says what a person has to look at", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find(({ id }) => id === "ENG-102")!;
    const reason = "Paws can't see whether pull request #7 merged. Look at it on the code host.";
    Object.assign(item, { state: "stopped", runId: null });
    snapshot.runs = snapshot.runs.filter(({ itemId }) => itemId !== item.id);
    snapshot.verdicts = snapshot.verdicts.filter(({ itemId }) => itemId !== item.id);
    snapshot.questions = snapshot.questions.filter(({ itemId }) => itemId !== item.id);
    item.timeline = [
      {
        ...{ at: "2026-10-09T20:58:00.000Z", kind: "transition", from: "merge_queue" },
        ...{ to: "cancelled", event: "cancel", reason, actor: "Ada" },
      },
    ];
    const page = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(page.slice(0, page.indexOf("History"))).toContain(esc(reason));
  });
  test("artifact links use the selected engine and wait for completed checks", () => {
    const snapshot = fullStatusFixture();
    const verdict = snapshot.verdicts[0];
    const check = verdict?.checks[0];
    const run = snapshot.runs.find((entry) => entry.itemId === verdict?.itemId);
    if (!verdict || !check || !run) throw new Error("missing verdict");
    check.logPath = "logs/check/1.log";
    check.evidencePath = "evidence/check/1.json";
    check.stdout = "Live output\n";
    const input = () =>
      model({
        snapshot,
        engineUrl: "https://engine.example/api/status",
        route: { view: "issues", id: run.itemId },
        closeout: openedView({ [checkKey(verdict.itemId, 1, check.id)]: true }),
      });
    expect(render(input()).content).toContain(
      'href="https://engine.example/api/closeout-artifact?',
    );
    check.state = "running";
    check.active = true;
    const live = render(input()).content;
    expect(live).not.toContain("/api/closeout-artifact?");
    expect(live).toContain("Download output");
  });

  test("overview groups work by phase with actionable issues first", () => {
    const view = render(model());
    expect(view.top).not.toContain("Demo data");
    expect(view.top).not.toContain("Refresh");
    expect(view.banner).toBe("");
    expect(view.content).toContain('Needs you<span class="ds-count">2</span>');
    expect(overviewIds(view.content)).toEqual([
      "ENG-103",
      "ENG-100",
      "ENG-102",
      "ENG-101",
      "ENG-104",
      "ENG-99",
    ]);
    expect(tallies(view.content)).toEqual([2, 1, 1, 1, 1]);
    expect(view.content).toContain('href="/issues/ENG-103#issue-questions"');
    expect(view.content).toContain("Answer question");
    expect(view.content).toContain("Closeout requirement unit exhausted (3/3)");
    expect(view.content).toContain('href="/issues/ENG-102"');
    expect(view.content).toContain('href="/issues/ENG-101"');
    expect(view.content).toContain("Blocked by ENG-101, ENG-102, ENG-103");
    expect(view.content).toContain("All issues");
    expect(view.content).not.toContain("Delivery");
    expect(view.content).not.toContain("Recent events");
    expect(view.content).not.toContain('href="/queue"');
    expect(view.content).not.toContain("/epics");
    expect(view.content).not.toContain("javascript:");
    expect(view.content.match(/Signed URL delivery/g)).toHaveLength(2);
    expect(overviewIds(view.content).filter((id) => id === "ENG-100")).toHaveLength(1);
  });

  test("overview tallies count grouped work and exclude stale merge queue entries", () => {
    const snapshot = fullStatusFixture();
    snapshot.questions = [];
    snapshot.verdicts = [];
    const at = (minutes: number) =>
      new Date(Date.parse(snapshot.generatedAt) - minutes * 60_000).toISOString();
    const byId = (id: string) => snapshot.items.find((entry) => entry.id === id)!;
    const extra = (id: string, state: FullStatus["items"][number]["state"]) => ({
      ...byId("ENG-102"),
      id,
      title: `Extra ${id}`,
      state,
      runId: null,
    });
    byId("ENG-101").state = "verifying";
    byId("ENG-100").state = "queued";
    byId("ENG-104").held = { reason: "blocked", blockers: ["ENG-103"] };
    snapshot.items.splice(0, 0, extra("ENG-110", "queued"));
    snapshot.items.push(extra("ENG-111", "running"));
    snapshot.mergeQueue = snapshot.mergeQueue.slice(0, 1);
    const fixing = byId("ENG-102");
    fixing.doing = { kind: "running", runners: ["agentbox"], since: at(8), stalled: false };
    fixing.activeMs = 74 * 60_000;
    const html = render(model({ snapshot })).content;
    expect(tallies(html)).toEqual([1, 3, 0, 3, 1]);
    snapshot.items = snapshot.items.filter((item) => item.id !== "ENG-104");
    const view = render(model({ snapshot })).content;
    expect(tallies(view)).toEqual([1, 3, 0, 2, 1]);
    expect(overviewIds(view)).toEqual([
      "ENG-103",
      "ENG-102",
      "ENG-101",
      "ENG-111",
      "ENG-110",
      "ENG-100",
      "ENG-99",
    ]);
    expect(overviewRow(view, "ENG-102")).toContain("Running on agentbox");
    expect(overviewRow(view, "ENG-102")).toContain('href="/issues/ENG-102"');
    expect(overviewRow(view, "ENG-103")).toContain('aria-label="Needs input"');
    expect(overviewRow(view, "ENG-110")).toContain("Waiting to start");
    expect(view.slice(view.indexOf("merged-heading"))).toContain("Audit event schema v2");
    expect(html).toContain("In flight");
    expect(html).toContain("Blocked by ENG-103");
  });

  test("a lifecycle entry reads `event → state` with its time and reason", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-102")!;
    item.timeline = [
      {
        at: "2026-10-09T20:58:00.000Z",
        kind: "restart",
        from: "verifying",
        to: "queued",
        event: "restart",
        reason: "findings",
        actor: "Ada",
      },
    ];
    const page = render(
      model({
        snapshot,
        route: { view: "issues", id: "ENG-102" },
        closeout: openedView({ "section\ndetails:ENG-102": true }),
      }),
    ).content;
    const entry = page.slice(page.indexOf('<li data-kind="restart">'));
    expect(entry).toContain('<span class="timeline-dot" data-state="queued" aria-hidden="true">');
    expect(entry).toContain(
      '<p class="timeline-move font-mono text-xs">restart <span class="text-muted-foreground"><span aria-hidden="true">→</span><span class="sr-only">to</span> Queued</span></p>',
    );
    expect(entry).toContain(
      `>${clock24("2026-10-09T20:58:00.000Z")}</time> · Back to the agent for Closeout findings. · by Ada</p>`,
    );
  });

  test("the issue page splits the time line by stage", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-102")!;
    item.doing = { kind: "running", runners: ["agentbox"], since: null, stalled: false };
    item.activeMs = 217 * 60_000;
    item.stageTimes = {
      implementation: { ms: 130 * 60_000, limitMs: 180 * 60_000 },
      fixes: { ms: 65 * 60_000, limitMs: 0 },
      closeout: { ms: 0, limitMs: 0 },
    };
    const page = render(model({ snapshot, route: { view: "issues", id: "ENG-102" } })).content;
    expect(page).toContain(
      '<span class="muted" data-item-now>Implementation 2 h 10 m of 3 h · Fixes 1 h 05 m (not counted)</span>',
    );
    expect(overviewRow(render(model({ snapshot })).content, "ENG-102")).toContain("3h 37m");
  });

  test("runner work still preparing shows Preparing on Overview, Issues and the issue page", () => {
    const snapshot = fullStatusFixture();
    snapshot.questions = [];
    snapshot.verdicts = [];
    const item = snapshot.items.find((entry) => entry.id === "ENG-102")!;
    item.timeline = [];
    item.activeMs = 3 * 60_000;
    const label = "Preparing: checking out and installing runtimes on agentbox";
    const views = () => {
      const overview = render(model({ snapshot })).content;
      return {
        overview: overviewRow(overview, "ENG-102"),
        issues: issueRow(
          render(model({ snapshot, route: { view: "issues", id: null } })).content,
          "ENG-102",
        ),
        page: render(model({ snapshot, route: { view: "issues", id: "ENG-102" } })).content,
      };
    };
    item.doing = { kind: "running", runners: ["agentbox"], since: null, phase: "preparing" };
    const preparing = views();
    expect(preparing.overview).toContain(label);
    expect(preparing.issues).toContain(label);
    expect(preparing.page).toMatch(new RegExp(`class="journey-activity[^"]*">.*${label}`));
    item.doing = { ...item.doing, phase: "agent" };
    const agent = views();
    for (const html of Object.values(agent)) expect(html).not.toContain("Preparing");
    expect(agent.overview).toContain("Running on agentbox");
    expect(agent.issues).toContain("Running on agentbox");
  });

  test("overview includes input holds without a question and paused work under Needs you", () => {
    const snapshot = fullStatusFixture();
    snapshot.questions = [];
    snapshot.verdicts = [];
    snapshot.items[0]!.state = "awaiting_input";
    const html = render(model({ snapshot })).content;
    expect(html).toContain("Review issue");
    expect(html).toContain("Waiting for your input");
    expect(html).not.toContain('href="/runs/r-102"');
    snapshot.runs[0]!.state = "paused";
    const paused = render(model({ snapshot })).content;
    expect(paused).toContain("This issue is paused");
    expect(paused.match(/data-overview-open="ENG-102"/g)).toHaveLength(1);
    expect(overviewIds(paused)).toContain("ENG-102");
  });

  test("Overview counts only active work as in flight", () => {
    const snapshot = fullStatusFixture();
    const [active, paused, cancelled, failed, manual, planning] = snapshot.items;
    const run = snapshot.runs[0]!;
    snapshot.questions = [];
    snapshot.verdicts = [];
    snapshot.items = [active!, paused!, cancelled!, failed!, manual!, planning!];
    Object.assign(active!, { state: "running", runId: null });
    Object.assign(paused!, { state: "stopped", runId: run.id });
    Object.assign(cancelled!, { state: "stopped", runId: null });
    Object.assign(failed!, { state: "needs_human", runId: null });
    Object.assign(manual!, { state: "needs_human", runId: null });
    Object.assign(planning!, { state: "planning", runId: null });
    run.state = "paused";
    const input = model({ snapshot });
    input.overview!.issues.find((item) => item.id === paused!.id)!.workState = "paused";
    input.overview!.issues.find((item) => item.id === failed!.id)!.workState = "failed";
    const html = render(input).content;
    expect(tallies(html)).toEqual([3, 1, 0, 0, 1]);
    expect(overviewIds(html)).toEqual([
      paused!.id,
      failed!.id,
      manual!.id,
      active!.id,
      cancelled!.id,
    ]);
    expect(overviewRow(html, paused!.id)).toContain('title="Paused"');
  });

  test("overview lists a verdict as needing a person only while the item is stopped on it", () => {
    const snapshot = fullStatusFixture();
    snapshot.questions = [];
    const verdict = snapshot.verdicts[0];
    const item = snapshot.items.find((entry) => entry.id === verdict?.itemId);
    const run = snapshot.runs.find((entry) => entry.id === item?.runId);
    if (!item || !run || !verdict) throw new Error("missing fixture");
    snapshot.items = [item];
    snapshot.mergeQueue = [];
    item.blockers = [];
    item.state = "verifying";
    run.state = "verifying";
    verdict.decision = "exhausted";
    const verifying = render(model({ snapshot })).content;
    expect(verifying).not.toContain('id="attention-heading"');
    expect(tallies(verifying)).toEqual([0, 1, 0, 0, 0]);
    expect(verifying).not.toContain("Closeout exhausted");
    item.state = "awaiting_input";
    run.state = "awaiting_input";
    expect(render(model({ snapshot })).content).toContain("Closeout exhausted");
    item.state = "needs_human";
    run.state = "stopped";
    verdict.decision = "blocked";
    expect(render(model({ snapshot })).content).toContain("Closeout blocked");
  });

  test("overview keeps finished work out of the active lists and shows it as recently merged", () => {
    const snapshot = fullStatusFixture();
    snapshot.questions = [];
    snapshot.items = snapshot.items.filter((item) => item.state === "merged");
    const html = render(model({ snapshot })).content;
    expect(tallies(html)).toEqual([0, 0, 0, 0, 1]);
    expect(overviewIds(html)).toEqual(["ENG-99"]);
    const merged = html.slice(html.indexOf("merged-heading"));
    expect(merged).toContain("Audit event schema v2");
    expect(merged).toContain("Merged #474");
    expect(html).toContain("Nothing needs you, and no work is running or waiting.");
    expect(html).not.toContain("attention-heading");
    expect(html).not.toContain("data-attention");
  });

  test("overview keeps the question, round and pull request over a phase that only names the state", () => {
    const snapshot = fullStatusFixture();
    const since = new Date(Date.parse(snapshot.generatedAt) - 14 * 60_000).toISOString();
    const waiting = snapshot.items.find((item) => item.id === "ENG-103")!;
    const verifying = snapshot.items.find((item) => item.id === "ENG-102")!;
    const plain = { kind: "waiting", since, lastSignalAt: null } as const;
    waiting.currentPhase = { ...plain, code: "awaiting_input", text: "Waiting for your answer" };
    verifying.state = "verifying";
    verifying.currentPhase = { ...plain, code: "verifying", text: "Verifying the work" };
    snapshot.verdicts.push({
      ...snapshot.verdicts[0]!,
      itemId: verifying.id,
      decision: "running",
      attempt: 1,
      maxAttempts: 3,
    });
    const html = render(model({ snapshot })).content;
    expect(overviewRow(html, waiting.id)).toContain("How long should export download links");
    expect(overviewRow(html, waiting.id)).toMatch(/class="overview-age"[^>]*>14m</);
    expect(overviewRow(html, verifying.id)).toContain("Closeout round 1 of 3");
    verifying.currentPhase = { ...plain, code: "test_slot", text: "Waiting for a test slot" };
    expect(overviewRow(render(model({ snapshot })).content, verifying.id)).toContain(
      ">Waiting for a test slot</span>",
    );
  });

  test("overview keeps questions reachable with no items and gives new work a useful empty state", () => {
    const snapshot = fullStatusFixture();
    snapshot.items = [];
    snapshot.questions = [
      snapshot.questions[0]!,
      { ...snapshot.questions[0]!, id: "Q-later", title: "Another question" },
    ];
    const html = render(model({ snapshot })).content;
    expect(tallies(html)).toEqual([1, 0, 0, 0, 0]);
    expect(html).toContain('href="/issues/ENG-103#issue-questions"');
    expect(overviewIds(html)).toEqual(["ENG-103"]);
    snapshot.questions = [];
    const empty = render(model({ snapshot })).content;
    expect(empty).toContain("Use New work to start a task or save it for later.");
    expect(empty).not.toContain("ds-group");
  });

  test("overview shows the setup checklist until every step is done", async () => {
    await showAgents(bundledAgents);
    const snapshot = fullStatusFixture();
    snapshot.items = [];
    snapshot.questions = [];
    const first = model({ snapshot });
    const setup = { role: "admin", issueVms: false } as const;
    first.setup = {
      ...setup,
      codeHost: true,
      issueVmAllowance: true,
      agent: false,
      delegated: false,
    };
    const html = render(first).content;
    const steps = [...html.matchAll(/data-setup-step="(\w+)"/g)].map((match) => match[1]);
    expect(steps).toEqual(["done", "done", "next", "todo", "todo"]);
    expect(html).toContain("Finish setting up Paws");
    const example = /<pre class="setup-step-code"><code>([^<]*)</.exec(html)![1]!;
    expect(parse(example)).toEqual({
      version: 1,
      agents: { implementer: { agent: "claude" }, reviewer: { agent: "codex" } },
    });
    expect(html).toContain('href="/workspace/virtual-machines"');
    expect(html).toContain("Use New work to start a task or save it for later.");
    const done = model({ snapshot });
    done.setup = { ...first.setup, issueVms: true, agent: true, delegated: true };
    expect(render(done).content).not.toContain("data-setup-checklist");
  });

  test("overview lists every active issue with no cap", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items[2]!;
    snapshot.items = Array.from({ length: 9 }, (_, index) => ({
      ...item,
      id: `WORK-${index}`,
      title: `Item ${index}`,
      runId: null,
      blockers: [],
    }));
    snapshot.questions = [];
    snapshot.verdicts = [];
    const html = render(model({ snapshot })).content;
    expect(overviewIds(html)).toHaveLength(9);
    expect(html).toContain("Item 8");
    expect(html).not.toContain("View all");
  });

  test("issue filters keep in-progress work out of Done", () => {
    const snapshot = fullStatusFixture();
    const html = render(model({ snapshot, route: { view: "issues", id: null } })).content;
    expect(issueRow(html, "ENG-102")).toContain('data-issue-state="active"');
    expect(issueRow(html, "ENG-100")).toContain('data-issue-state="needs"');
    expect(issueRow(html, "ENG-99")).toContain('data-issue-state="done"');
    const open = snapshot.items.find((item) => item.id === "ENG-99");
    if (!open) throw new Error("missing item");
    open.state = "running";
    const active = render(model({ snapshot, route: { view: "issues", id: null } })).content;
    expect(issueRow(active, "ENG-99")).toContain('data-issue-state="active"');
    expect(issueRow(active, "ENG-99")).not.toContain('data-issue-state="done"');
  });

  test("issues list shows the project and unmerged blockers", () => {
    const html = render(model({ route: { view: "issues", id: null } })).content;
    const blocked = issueRow(html, "ENG-104");
    expect(blocked).toContain("Audit log export");
    expect(blocked).toContain("Blocked by ENG-101, ENG-102, ENG-103");
    const solo = issueRow(html, "ENG-102");
    expect(solo).not.toContain("Audit log export");
    expect(solo).not.toContain("Blocked by");
    const detail = render(model({ route: { view: "issues", id: "ENG-101" } })).content;
    expect(detail).toContain("Jonas Berg");
    expect(detail).toContain("Audit log export");
    expect(detail).toContain('id="activity-heading">History</h2>');
    expect(detail).toContain("PR #479");
    expect(detail).not.toContain('href="/issues/ENG-99"');
    expect(detail).toContain('href="/issues/ENG-104"');
  });

  test("the issues list groups rows and puts blockers in status detail", () => {
    const snapshot = fullStatusFixture();
    snapshot.items.find((item) => item.id === "ENG-104")!.blockers = ["ENG-101", "ENG-102"];
    const html = render(model({ snapshot, route: { view: "issues", id: null } })).content;
    expect(html).toContain('role="table" aria-label="Issues"');
    expect([...html.matchAll(/data-issue-group="([^"]+)"/g)].map(([, group]) => group)).toEqual([
      "needs",
      "flight",
      "merge",
      "queued",
      "done",
    ]);
    const rows = [
      ...html.matchAll(
        /<div[^>]*data-issue-id="([^"]+)"[^>]*class="ds-row issue-columns issue-row"[^>]*>/g,
      ),
    ];
    expect(rows.map((row) => row[1]).sort()).toEqual(snapshot.items.map((item) => item.id).sort());
    const blocked = issueRow(html, "ENG-104");
    expect(blocked).toContain('class="issue-title" title="Admin export UI"');
    expect(blocked).toContain("data-wait-reason>Blocked by ENG-101, ENG-102</span>");
    expect(blocked).not.toContain('href="/issues/ENG-101"');
    const filtered = rows.filter((row) =>
      issueRowMatches(
        {
          state: /data-issue-state="([^"]+)"/.exec(row[0])?.[1],
          project: /data-issue-project="([^"]+)"/.exec(row[0])?.[1],
        },
        { state: "all", owner: "all", project: NO_PROJECT_FILTER },
      ),
    );
    expect(filtered.map((row) => row[1]).sort()).toEqual(
      snapshot.items
        .filter((item) => !item.project)
        .map((item) => item.id)
        .sort(),
    );
    expect(filtered.length).toBeGreaterThan(0);
    expect(filtered.length).toBeLessThan(rows.length);
  });

  test("finished native work offers Archive and archived work offers Restore", () => {
    const snapshot = fullStatusFixture();
    const finished = snapshot.items.find((item) => item.id === "ENG-99")!;
    finished.version = 3;
    finished.archivable = true;
    const archived = {
      ...structuredClone(finished),
      id: "ENG-98",
      title: "Archived export",
      archivedAt: snapshot.generatedAt,
      archivable: true,
      version: 4,
    };
    const archivedElsewhere = {
      ...archived,
      id: "ENG-96",
      title: "Archived by someone else",
      archivable: undefined,
    };
    const stopped = { ...finished, id: "ENG-97", state: "stopped" as const, archivable: undefined };
    snapshot.items.push(archived, archivedElsewhere, stopped);
    const html = render(model({ snapshot, route: { view: "issues", id: null } })).content;
    expect(html).toContain('data-issue-filter="archived"');
    expect(issueRow(html, "ENG-99")).toContain('data-work-archive="archive"');
    const archivedRow = issueRow(html, "ENG-98");
    expect(archivedRow).toContain('hidden=""');
    expect(archivedRow).toContain('data-work-archive="restore"');
    expect(issueRow(html, "ENG-96")).not.toContain("data-work-archive");
    expect(issueRow(html, "ENG-97")).not.toContain("data-work-archive");
    expect(archivedRow).toContain('data-issue-pick="ENG-98"');
    expect(archivedRow).toContain('data-issue-version="4"');
    expect(issueRow(html, "ENG-96")).not.toContain("data-issue-pick");
    expect(html).toContain('data-issue-bulk="archive"');
    expect(html).toContain('data-issue-bulk="restore"');
    expect(html).toContain("Retry failed");
  });

  test("CI waits have their own issue group and count as waiting to merge on Overview", () => {
    const snapshot = fullStatusFixture();
    const waiting = snapshot.items.find((item) => item.id === "ENG-101")!;
    waiting.mergePhase = "ci";
    snapshot.items.push({ ...waiting, id: "ENG-110", mergePhase: "queued" });
    snapshot.items.push({ ...waiting, id: "ENG-111", state: "verifying" });
    snapshot.mergeQueue.find((entry) => entry.itemId === waiting.id)!.ciWait = {
      head: null,
      startedAt: new Date(Date.parse(snapshot.generatedAt) - 9 * 60_000).toISOString(),
      checks: [],
      passed: 4,
      total: 7,
    };

    const route = { view: "issues", id: null } as const;
    const issues = render({
      ...model({ snapshot, route }),
      mergeQueue: mergeQueueOf(snapshot),
    }).content;
    expect(issues.indexOf('data-issue-group="closeout"')).toBeLessThan(
      issues.indexOf('data-issue-group="ci"'),
    );
    expect(issues.indexOf('data-issue-group="ci"')).toBeLessThan(
      issues.indexOf('data-issue-group="merge"'),
    );
    expect(issueRow(issues, "ENG-101")).toContain("issue-ci-status");
    expect(issueRow(issues, "ENG-101")).toContain("4 of 7 checks · 9 min");
    expect(issueRow(issues, "ENG-110")).not.toContain("issue-ci-status");
    const overview = render(model({ snapshot })).content;
    expect(overview).toContain('data-overview-count="merge">2</b>');
    expect(overviewRow(overview, "ENG-101")).toContain("#479 · CI 4 of 7 checks");
    expect(overviewRow(overview, "ENG-101")).toContain('aria-label="Merge queue"');
  });

  test("the Issues search matches id, title, state and project on top of the filters", () => {
    const snapshot = fullStatusFixture();
    const html = render(model({ snapshot, route: { view: "issues", id: null } })).content;
    expect(html).toContain('id="issue-search"');
    expect(html).toContain("data-issue-search-field");
    expect(html).toContain('<p class="issue-filter-empty" hidden>');
    const rows = [
      ...html.matchAll(
        /<div[^>]*data-issue-id="[^"]+"[^>]*class="ds-row issue-columns issue-row"[^>]*>/g,
      ),
    ].map((row) => ({
      id: /data-issue-id="([^"]+)"/.exec(row[0])![1]!,
      state: /data-issue-state="([^"]+)"/.exec(row[0])?.[1],
      project: /data-issue-project="([^"]+)"/.exec(row[0])?.[1],
      text: /data-issue-search="([^"]*)"/.exec(row[0])?.[1],
    }));
    const shown = (query: string, state: "all" | "active" | "needs" | "done" = "all") =>
      rows
        .filter((row) => issueRowMatches(row, { state, owner: "all", project: "", query }))
        .map((row) => row.id);
    const first = snapshot.items[0]!;
    expect(shown(first.id.toLowerCase())).toContain(first.id);
    const word = first.title.split(" ").find((part) => part.length > 3)!;
    expect(shown(` ${word.toUpperCase()} `)).toContain(first.id);
    const project = snapshot.items.find((item) => item.project)!;
    expect(shown(project.project!.name)).toContain(project.id);
    const needs = rows.filter((row) => row.state === "needs").map((row) => row.id);
    expect(needs.length).toBeGreaterThan(0);
    expect(shown("needs attention")).toEqual(expect.arrayContaining(needs));
    expect(shown("")).toEqual(rows.map((row) => row.id));
    expect(shown("no-such-issue-zzz")).toEqual([]);
    expect(shown(first.id, "done").length).toBeLessThanOrEqual(
      rows.filter((row) => row.state === "done").length,
    );
    for (const id of shown(first.title.slice(0, 6), "active"))
      expect(rows.find((row) => row.id === id)!.state).toBe("active");
  });

  test("Mine matches the viewer's issues together with the other filters", () => {
    const row = { ownerId: "ada", state: "needs", project: "p1", agent: "Claude", text: "PAS-7" };
    const other = { ...row, ownerId: "ben" };
    const unowned = { ...row, ownerId: undefined };
    const everyone = issueFilterFromSearch("");
    const mine = issueFilterFromSearch("?owner=mine");
    const combined = issueFilterFromSearch(
      "?owner=mine&state=needs&project=p1&agent=Claude&q=pas-7",
    );
    expect([row, other, unowned].filter((item) => issueRowMatches(item, everyone, "ada"))).toEqual([
      row,
      other,
      unowned,
    ]);
    expect([row, other, unowned].filter((item) => issueRowMatches(item, mine, "ada"))).toEqual([
      row,
    ]);
    expect(issueRowMatches(unowned, mine)).toBe(false);
    expect(issueRowMatches(row, combined, "ada")).toBe(true);
    for (const change of [
      { state: "done" },
      { project: "p2" },
      { agent: "Codex" },
      { text: "PAS-8" },
    ])
      expect(issueRowMatches({ ...row, ...change }, combined, "ada")).toBe(false);
  });

  test("the Issues filter reads and writes state, owner, project, agent and q in the query string", () => {
    expect(issueFilterFromSearch("?owner=mine").owner).toBe("mine");
    expect(issueFilterFromSearch("?owner=all", "mine").owner).toBe("all");
    expect(issueFilterFromSearch("", "mine").owner).toBe("mine");
    expect(issueFilterSearch("", issueFilterFromSearch("?owner=mine"))).toBe("?owner=mine");
    expect(issueFilterSearch("?owner=mine", issueFilterFromSearch(""))).toBe("");
    expect(issueFilterFromSearch("?q=PAS-7")).toEqual({
      state: "all",
      owner: "all",
      project: "",
      agent: "",
      query: "PAS-7",
    });
    expect(issueFilterFromSearch("?state=needs&project=p1&agent=Claude&q=a%20b")).toEqual({
      state: "needs",
      owner: "all",
      project: "p1",
      agent: "Claude",
      query: "a b",
    });
    expect(issueFilterFromSearch("?state=bogus").state).toBe("all");
    const defaults = issueFilterFromSearch("");
    expect(issueFilterSearch("", { ...defaults, query: "PAS-7" })).toBe("?q=PAS-7");
    expect(issueFilterSearch("?q=PAS-7&x=1", defaults)).toBe("?x=1");
    expect(issueFilterSearch("?q=x", defaults)).toBe("");
    expect(
      issueFilterSearch("", {
        ...defaults,
        state: "done",
        project: "none",
        agent: "Codex",
        query: "a",
      }),
    ).toBe("?state=done&project=none&agent=Codex&q=a");
  });

  test("a queued item shows its place in line on the run and issue pages", () => {
    const snapshot = fullStatusFixture();
    const run = snapshot.runs.find((entry) => entry.id === "r-102");
    const item = snapshot.items.find((entry) => entry.id === run?.itemId);
    if (!run || !item) throw new Error("missing fixture");
    item.state = "queued";
    const before = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
    expect(before).not.toContain("in line");
    item.queue = { position: 2, busySlots: 4, totalSlots: 4 };
    const page = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
    expect(page).toContain("Queued, 2nd in line. 4 of 4 runner slots are busy.");
    expect(page).toContain('<span class="result-icon" aria-hidden="true">2</span>');
    expect(page).toContain(`Paws starts ${item.id} when a slot frees.`);
    expect(page).toContain('data-issue-glyph="queued" data-label');
    item.queue = { position: 11, busySlots: 1, totalSlots: 1 };
    const issue = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(issue).toContain("Queued, 11th in line. 1 of 1 runner slot is busy.");
    item.state = "running";
    expect(
      render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content,
    ).not.toContain("in line");
  });

  test("a queued item names what it waits for instead of slots", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items[0]!;
    item.state = "queued";
    delete item.held;
    const issue = () => render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    const until = Date.UTC(2026, 10, 18, 21, 30);
    item.queue = {
      position: 1,
      busySlots: 1,
      totalSlots: 4,
      waitingFor: {
        kind: "quota",
        text: "Waiting for an agent account's quota: claude-main resets at 2026-11-18 21:30 UTC",
        until,
      },
    };
    const quota =
      issue().match(/<section class="closeout-result queue-notice".*?<\/section>/)?.[0] ?? "";
    expect(quota).toContain(
      esc(
        `Waiting for an agent account's quota: claude-main resets at 2026-11-18 21:30 UTC until ${clock24(new Date(until).toISOString())}`,
      ),
    );
    expect(quota).toContain(
      `<a href="${esc(routeHref({ view: "settings", page: "agent-accounts" }))}">Manage agent accounts</a>`,
    );
    expect(quota).not.toContain("runner slot");
    expect(quota).not.toContain("when a slot frees");
    item.queue = {
      position: 2,
      busySlots: 4,
      totalSlots: 4,
      waitingFor: { kind: "slots", text: "Queued, 2nd in line. 4 of 4 runner slots are busy." },
    };
    const slots = issue();
    expect(slots).toContain("Queued, 2nd in line. 4 of 4 runner slots are busy.");
    expect(slots).toContain(`Paws starts ${item.id} when a slot frees.`);
    expect(slots).not.toContain("Manage agent accounts");
  });

  test("a held item shows why it waits on its issue page", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items[0]!;
    item.state = "queued";
    item.blockers = [];
    delete item.queue;
    const issue = () => render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(issue()).not.toContain("Waiting:");
    const lines: [NonNullable<typeof item.held>, string][] = [
      [{ reason: "blocked", blockers: ["PAS-367"] }, "Waiting: blocked by PAS-367"],
      [{ reason: "blocked", blockers: [] }, "Waiting: blocked by another issue"],
      [{ reason: "project", blockers: [] }, "Waiting: its project has not released it yet"],
      [{ reason: "cap", blockers: [] }, "Waiting: its owner already runs the most items at once"],
      [{ reason: "slot", blockers: [] }, "Waiting: no free slot on any runner"],
      [{ reason: "workspace", blockers: [] }, "Waiting: its workspace is not ready"],
      [
        { reason: "overlap", blockers: ["PAS-785"], files: ["src/dashboard/src/live/provider.ts"] },
        "Held: waiting for PAS-785 to merge (both change provider.ts)",
      ],
    ];
    for (const [held, line] of lines) {
      item.held = held;
      expect(issue()).toContain(line);
    }
    item.held = { reason: "workspace", blockers: [] };
    expect(render(model({ snapshot, route: { view: "issues", id: null } })).content).toContain(
      "data-wait-reason>Waiting: its workspace is not ready</span>",
    );
    item.held = { reason: "slot", blockers: [] };
    item.queue = { position: 2, busySlots: 4, totalSlots: 4 };
    expect(issue()).toContain("Queued, 2nd in line. 4 of 4 runner slots are busy.");
    expect(issue()).toContain("Waiting: no free slot on any runner.");
    item.state = "running";
    expect(issue()).not.toContain("Waiting:");
  });

  test("an item in the merge queue shows its place on the run and issue pages", () => {
    const snapshot = fullStatusFixture();
    const run = snapshot.runs.find((entry) => entry.id === "r-102");
    const item = snapshot.items.find((entry) => entry.id === run?.itemId);
    if (!run || !item) throw new Error("missing fixture");
    item.state = "merge_queue";
    const before = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
    expect(before).not.toContain("queue</h3>");
    item.mergeQueue = { repository: "acme/platform", position: 2, total: 3, ahead: "ENG-101" };
    const page = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
    expect(page).toContain("Second in the acme/platform queue");
    expect(page).toContain("position 2");
    expect(page).toContain("ENG-101 merges first.");
    item.mergeQueue = { repository: "acme/platform", position: 1, total: 1, ahead: null };
    const issue = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(issue).toContain("First in the acme/platform queue");
    expect(issue).toContain("This pull request moves now");
    item.state = "verifying";
    item.mergeQueue = {
      repository: "acme/platform",
      position: 1,
      total: 3,
      ahead: null,
      rechecking: true,
    };
    const rechecking = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(rechecking).toContain("Re-checking, keeps its place.");
    expect(rechecking).not.toContain("Not in the merge queue yet.");
    item.state = "merge_queue";
    item.mergeQueue = { repository: "acme/platform", position: 2, total: 3, ahead: null };
    expect(render(model({ snapshot, route: { view: "issues", id: item.id } })).content).toContain(
      "This pull request moves now",
    );
    item.state = "running";
    expect(
      render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content,
    ).not.toContain("acme/platform queue");
  });

  test("an item in the GitHub merge queue shows GitHub's position and state", () => {
    const snapshot = fullStatusFixture();
    const run = snapshot.runs.find((entry) => entry.id === "r-102");
    const item = snapshot.items.find((entry) => entry.id === run?.itemId);
    if (!run || !item) throw new Error("missing fixture");
    item.state = "merge_queue";
    item.githubQueue = {
      position: 2,
      state: "AWAITING_CHECKS",
      line: "Second in the acme/platform GitHub merge queue, waiting for checks.",
    };
    const page = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
    expect(page).toContain("Second in the acme/platform GitHub merge queue, waiting for checks.");
    expect(page).toContain("Paws does not rebase it or run Closeout again.");
    delete item.githubQueue;
    expect(
      render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content,
    ).not.toContain("GitHub merge queue");
  });

  test("an issue detail renders the verification section", () => {
    const html = render(model({ route: { view: "issues", id: "ENG-100" } })).content;
    expect(html).toContain("<h2>Closeout</h2>");
    expect(html).toContain("Exhausted");
    expect(html).toContain('data-action="toggle-check"');
    expect(html).not.toContain('aria-label="Candidate"');
    expect(html).toContain('class="issue-blocking"');
    expect(html).not.toContain("/verdicts");
  });

  test("Run history starts with the newest events and preserves round numbers and source order", () => {
    const data = model({
      route: { view: "issues", id: "ENG-101" },
      issueTab: "history",
      issueViewMode: "simple",
    });
    const run = data.issue!.runs.find((entry) => entry.id === "r-101")!;
    const earlier = "2026-10-09T21:31:00.000Z";
    const later = "2026-10-09T22:04:00.000Z";
    run.activity = [
      { at: later, kind: "tool", text: "First at 22:04" },
      { at: earlier, kind: "tool", text: "Older update" },
      { at: later, kind: "tool", text: "Last at 22:04" },
    ];
    const html = render(data).content as string;
    expect(html).not.toContain(">History</h2>");
    expect(html).toContain("Closeout round 2: accepted");
    expect(html.indexOf("Closeout round 2: accepted")).toBeLessThan(
      html.indexOf("Closeout round 1: sent back"),
    );
    expect(html.indexOf("Closeout round 1: sent back")).toBeLessThan(
      html.indexOf(">Started</span>"),
    );
    expect(html).toContain("Last at 22:04");
    expect(html.indexOf("Last at 22:04")).toBeLessThan(html.indexOf("First at 22:04"));
    expect(html.indexOf("First at 22:04")).toBeLessThan(html.indexOf("Older update"));
    expect(run.activity[0]!.text).toBe("First at 22:04");
    const changes = html.slice(html.indexOf('class="timeline-list"'));
    expect(changes.indexOf(later)).toBeLessThan(changes.indexOf(earlier));
  });

  test("item activity is a plain section with its links as one row of buttons", () => {
    const snapshot = fullStatusFixture();
    snapshot.source = "live";
    const run = snapshot.runs.find((entry) => entry.state === "running");
    if (!run) throw new Error("missing running run");
    run.links = [{ label: "Linear issue", href: "https://linear.app/acme/issue/ENG-1" }];
    run.activity.push({ at: "2026-10-09T20:20:00.000Z", kind: "tool", text: "bun test" });
    for (const state of ["running", "verifying", "done"] as const) {
      run.state = state;
      const html = render(model({ snapshot, route: { view: "issues", id: run.itemId } })).content;
      const section = activitySection(html);
      expect(html).not.toContain('<details class="run-activity"');
      expect(section).toContain("<h2");
      expect(section).toContain(">History</h2>");
      expect(section).not.toContain(esc(run.summary));
      expect(section).toContain("bun test");
      expect(section).toContain("data-newest-first");
      const actions = section.slice(0, section.indexOf('class="log"'));
      expect(actions).toContain('aria-label="Open full agent transcript">Transcript</a>');
      expect(actions).toContain('<div class="row wrap"><a class="btn" href="');
      expect(actions).toContain(
        '<a class="btn" href="https://linear.app/acme/issue/ENG-1" target="_blank" rel="noopener noreferrer">Linear issue</a>',
      );
    }
  });

  test("issues, runs, and questions each render", () => {
    const issues = render(model({ route: { view: "issues", id: null } })).content;
    expect(issues).toContain('data-issue-filter="active"');
    expect(issues).toContain("Audit log export");
    expect(render(model({ route: { view: "issues", id: "ENG-104" } })).content).toContain(
      "Admin export UI",
    );
    expect(render(model({ route: { view: "issues", id: "ENG-103" } })).content).toContain(
      "ask_team → Q-41",
    );
    expect(render(model({ route: { view: "issues", id: "ENG-100" } })).content).toContain(
      "legal-hold",
    );
    const snapshot = fullStatusFixture();
    const question = snapshot.questions[0]!;
    question.links = [
      { label: "Answer in Linear", href: "https://linear.app/paws/issue/ENG-1#session" },
    ];
    const html = render(
      model({ snapshot, route: { view: "issues", id: question.itemId } }),
    ).content;
    expect(html).toContain('href="https://linear.app/paws/issue/ENG-1#session"');
    expect(html).toContain("Answer in Linear");
    expect(html).not.toContain("Read-only.");
  });

  test("an answerable question renders one choice per option and a free-text answer", () => {
    const snapshot = fullStatusFixture();
    const question = snapshot.questions[0]!;
    question.answerable = true;
    const html = render(
      model({ snapshot, route: { view: "issues", id: question.itemId } }),
    ).content;
    expect(html).toContain(`data-question-answer="${question.id}"`);
    expect(html.match(/<input type="radio" name="option-Q-41"/g)).toHaveLength(
      question.options.length,
    );
    for (const option of question.options) expect(html).toContain(`value="${esc(option)}"`);
    expect(html).toContain('<textarea name="answer"');
    expect(html).toContain(
      '<button class="btn primary" type="submit" disabled="">Reply and resume</button>',
    );
    expect(html).toContain("Answering here also posts your answer in Linear.");
    expect(html).not.toContain("Answer in the source conversation to continue.");
  });

  test("a merge GitHub refused renders its Retry merge option", () => {
    const snapshot = fullStatusFixture();
    const question = snapshot.questions[0]!;
    question.answerable = true;
    question.options = ["Retry merge"];
    question.body =
      "GitHub refused to merge the pull request with status 405.\n\nGitHub says: At least 1 approving review is required.";
    const html = render(
      model({ snapshot, route: { view: "issues", id: question.itemId } }),
    ).content;
    expect(html).toContain('type="radio" name="option-Q-41" value="Retry merge"');
    expect(html).toContain("At least 1 approving review is required.");
  });

  test("a question that is not answerable keeps its read-only options", () => {
    const snapshot = fullStatusFixture();
    const question = snapshot.questions[0]!;
    question.links = [];
    const html = render(
      model({ snapshot, route: { view: "issues", id: question.itemId } }),
    ).content;
    expect(html).not.toContain("data-question-answer");
    expect(html).not.toContain('name="option"');
    expect(html).not.toContain('<textarea name="answer"');
    for (const option of question.options) expect(html).toContain(esc(option));
    expect(html.match(/class="opt static/g)).toHaveLength(question.options.length);
    expect(html).toContain("Answer in the source conversation to continue.");
    expect(html).not.toContain("Answering here also posts your answer in Linear.");
  });

  test("escapes text and drops non-http links", () => {
    const snapshot = fullStatusFixture();
    const item = snapshot.items.find((entry) => entry.id === "ENG-104");
    if (!item) throw new Error("missing item");
    item.title = `<script>alert(1)</script>`;
    item.links = [{ label: "bad", href: "javascript:alert(1)" }];
    const html = render(model({ route: { view: "issues", id: item.id }, snapshot })).content;
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("javascript:");
  });

  test("a live snapshot hides the engine address and live banner", () => {
    const snapshot = fullStatusFixture();
    snapshot.source = "live";
    const view = render(model({ snapshot, engineUrl: "http://127.0.0.1:8787" }));
    expect(view.top).not.toContain("Live");
    expect(view.top).not.toContain("Demo data");
    expect(view.top).not.toContain("Engine");
    expect(view.banner).not.toContain("127.0.0.1:8787");
    expect(view.banner.toLowerCase()).not.toContain("sample");
  });

  test("an empty live database tells the operator to delegate an issue", () => {
    const snapshot = fullStatusFixture();
    snapshot.source = "live";
    snapshot.items = [];
    snapshot.runs = [];
    snapshot.questions = [];
    snapshot.verdicts = [];
    snapshot.mergeQueue = [];
    const view = render(model({ snapshot, engineUrl: "http://127.0.0.1:8787" }));
    expect(view.top).not.toContain("Live");
    expect(view.top).not.toContain("Demo data");
    expect(view.content).toContain(
      "No issues yet. Use New work to start a task or save it for later.",
    );
    expect(view.content).not.toContain("Audit log export");
  });

  test("an address without a page of its own opens the overview", () => {
    expect(parseRoute("")).toEqual({ view: "overview" });
    expect(parseRoute("/issues/ENG-104")).toEqual({ view: "issues", id: "ENG-104" });
    expect(parseRoute("/questions/Q-41")).toEqual({ view: "question", id: "Q-41" });
    expect(parseRoute("/runs/r-102")).toEqual({ view: "overview" });
  });

  test("a question's link shows loading until its issue opens", () => {
    const route = { view: "question", id: "Q-41" } as const;
    expect(render(model({ route, phase: "loading" })).content).toContain("Loading status");
  });
});

function issueRow(html: string, id: string): string {
  const marker = `data-issue-id="${id}"`;
  const at = html.indexOf(marker);
  if (at < 0) throw new Error(`missing issue row ${id}`);
  const start = html.lastIndexOf("<div", at);
  const end = html.indexOf("</div></div></div>", html.indexOf('class="issue-age"', at));
  return html.slice(start, end);
}

function activitySection(html: string): string {
  const start = html.indexOf('<section class="issue-line-section history-section');
  if (start < 0) throw new Error("missing item activity");
  return html.slice(start, html.indexOf("</section>", start));
}

test("CI failure without an external URL links to its complete stored log", () => {
  const snapshot = fullStatusFixture();
  const item = snapshot.items[0]!;
  snapshot.ciRounds = [
    {
      itemId: item.id,
      runId: null,
      round: 1,
      head: "a".repeat(40),
      next: "asked",
      fix: null,
      fixLimit: 3,
      recordedAt: snapshot.generatedAt,
      checks: [
        {
          name: "test",
          state: "failed",
          url: null,
          startedAt: null,
          completedAt: null,
          logTail: "summary",
          logSource: "actions",
          logPath: "/api/issues/ENG-100/attempts/1/checks/1/log?ci=1&full=1",
        },
      ],
    },
  ];
  const html = render(model({ snapshot, route: { view: "issues", id: item.id } })).content;
  expect(html).toContain('href="/api/issues/ENG-100/attempts/1/checks/1/log?ci=1&amp;full=1"');
  expect(html).toContain("Stored log");
});

describe("Issues rows say what is being asked or happening", () => {
  function row(
    id: string,
    change: (snapshot: FullStatus, item: FullStatus["items"][number]) => void,
  ) {
    const snapshot = fullStatusFixture();
    change(
      snapshot,
      snapshot.items.find((item) => item.id === id)!,
    );
    const html = render({
      ...model({ snapshot, route: { view: "issues", id: null } }),
      mergeQueue: mergeQueueOf(snapshot),
    }).content;
    const start = html.indexOf(`data-issue-id="${id}"`);
    const cell = html.slice(html.indexOf("data-wait-reason>", start) + 17);
    return cell
      .slice(0, cell.indexOf('<span role="cell"'))
      .replace(/<[^>]+>/g, "")
      .trim();
  }
  const phase = (kind: "attention" | "waiting" | "working" | "inactive", text: string) => ({
    code: "x",
    text,
    kind,
    since: "2026-10-09T21:24:00.000Z",
    lastSignalAt: null,
  });

  test("a waiting issue shows its question, not that it waits", () => {
    expect(
      row("ENG-104", (_, item) => {
        item.state = "awaiting_input";
        item.blockers = [];
        item.currentPhase = phase("attention", "Waiting for your answer");
        item.doing = { kind: "person", runners: [], since: null, question: "Keep the old links?" };
      }),
    ).toBe("Keep the old links?");
  });

  test("blocker references keep every provider key intact", () => {
    const blocked = (blockers: string[]) =>
      row("ENG-104", (_, item) => {
        item.blockers = blockers;
        delete item.currentPhase;
        delete item.held;
      });
    expect(blocked(["ENG-101", "ENG-102", "ENG-103"])).toBe("Blocked by ENG-101, ENG-102, ENG-103");
    expect(blocked(["ENG-101", "ENG-102"])).toBe("Blocked by ENG-101, ENG-102");
    expect(blocked(["ENG-101", "OPS-2", "ENG-103"])).toBe("Blocked by ENG-101, OPS-2, ENG-103");
  });

  test("a queued merge names its pull request and the issue ahead, a merged one its request", () => {
    const pr = { number: 479, url: "https://github.com/acme/platform/pull/479" };
    expect(
      row("ENG-104", (snapshot, item) => {
        item.state = "merge_queue";
        item.pr = { ...item.pr, ...pr };
        item.currentPhase = phase("waiting", "Waiting for merge turn");
        snapshot.mergeQueue.push({
          ...snapshot.mergeQueue[0]!,
          position: 2,
          itemId: "ENG-104",
          waitingFor: "ahead",
        });
      }),
    ).toStartWith("#479 · behind ENG-101");
    expect(
      row("ENG-104", (_, item) => {
        item.state = "merged";
        item.pr = { ...item.pr, ...pr };
        item.currentPhase = phase("inactive", "Merged");
      }),
    ).toBe("Merged #479");
  });

  test("Waiting for CI is a tab only while an issue waits for it", () => {
    const html = render(model({ route: { view: "issues", id: null } })).content;
    expect(html).toMatch(/<button hidden=""[^>]*data-issue-filter="ci"/);
  });
});
