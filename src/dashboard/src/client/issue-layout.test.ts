import { expect, test } from "bun:test";
import { fullStatusFixture, pageData } from "../../test/fixtures";
import type { ItemState, StatusItem } from "../contract";
import { ISSUE_SLOTS } from "./issue-layout";
import { render } from "./render";

type Data = ReturnType<typeof pageData>;

function page(
  id: string,
  mode: "simple" | "detailed",
  change: (item: StatusItem, data: Data) => void = () => {},
): string {
  const data = pageData(fullStatusFixture(), { view: "issues", id });
  change(data.issue!.issue, data);
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    ...data,
    issueViewMode: mode,
  }).content as string;
}

function statusOf(html: string): string | undefined {
  return html.match(/data-issue-status="([a-z_]+)"/)?.[1];
}

test("the layout always renders every named slot, in both views", () => {
  for (const mode of ["simple", "detailed"] as const) {
    const html = page("ENG-102", mode);
    for (const slot of ISSUE_SLOTS) expect(html).toContain(`data-issue-slot="${slot}"`);
    expect(html).toContain('aria-label="Issue properties" data-issue-slot="rail"');
    expect(html).toContain(
      `id="issue-view-${mode}" class="closeout-chip" data-action="issue-mode" data-mode="${mode}" aria-pressed="true"`,
    );
  }
});

test("working, paused, stopped, unavailable and completed each read differently", () => {
  const states: [string, (item: StatusItem, data: Data) => void, string, string][] = [
    ["working", () => {}, "Working", "execution-controls"],
    [
      "paused",
      (item, data) => {
        item.doing = { kind: "paused", runners: [], since: null };
        for (const run of data.issue!.runs) if (run.itemId === item.id) run.state = "paused";
      },
      "Paused.",
      "execution-controls",
    ],
    [
      "stopped",
      (item) => void (item.state = "stopped" as ItemState),
      "Stopped.",
      ">Stopped</span>",
    ],
    [
      "unavailable",
      (item) =>
        void (item.currentPhase = {
          code: "unknown",
          kind: "unknown",
          text: "No report",
        } as StatusItem["currentPhase"]),
      "Status unavailable.",
      "Check runners",
    ],
    ["done", (item) => void (item.state = "completed" as ItemState), "No action needed.", "Done"],
  ];
  for (const [kind, change, lead, marker] of states) {
    const html = page("ENG-102", "simple", change);
    expect(statusOf(html)).toBe(kind);
    expect(html).toContain(`data-issue-next="${kind}"`);
    expect(html).toContain(lead);
    expect(html).toContain(marker);
  }
});

test("a needed decision and a failure are distinct from waiting", () => {
  expect(statusOf(page("ENG-100", "simple"))).toBe("decision");
  expect(statusOf(page("ENG-104", "simple"))).toBe("waiting");
  const failed = page("ENG-102", "simple", (item) => void (item.state = "needs_human"));
  expect(statusOf(failed)).toBe("failed");
  expect(failed).toContain("Execution stopped with an error and has nothing to ask.");
  const answeredStop = page("ENG-100", "simple", (item, data) => {
    data.issue!.questions = [];
    item.state = "needs_human";
  });
  expect(statusOf(answeredStop)).toBe("failed");
  expect(answeredStop).not.toContain("Closeout needs a decision");
});

test("Simple keeps checks in the rail and Detailed moves live check evidence into the page", () => {
  const simple = page("ENG-101", "simple");
  const detailed = page("ENG-101", "detailed");
  const rail = (html: string) => html.slice(html.indexOf('data-issue-slot="rail"'));
  const main = (html: string) =>
    html.slice(html.indexOf('data-issue-slot="main"'), html.indexOf('data-issue-slot="rail"'));
  expect(rail(simple)).toContain("Properties");
  expect(rail(detailed)).toContain("Properties");
  expect(main(simple)).not.toContain("Recent activity");
  expect(main(detailed)).toContain("Recent activity");
});

test("with no external issue the page keeps Paws navigation and leaves out tracker links", () => {
  const html = page("ENG-102", "simple", (item, data) => {
    item.links = [];
    item.session = undefined;
    for (const run of data.issue!.runs) run.links = [];
    item.state = "stopped";
  });
  expect(html).not.toContain("Open in Linear");
  expect(html).not.toContain("Linear session");
  expect(html).toContain("Start it again to continue.");
  expect(html).toContain("ENG-102");
  const linked = page("ENG-102", "simple", (item) => {
    item.links = [{ label: "Linear", href: "https://linear.app/acme/issue/ENG-102" }];
    item.state = "stopped";
  });
  expect(linked).toContain("Open in Linear");
  expect(linked).toContain("Restart it from its Linear session.");
  expect(linked.split('href="https://linear.app/acme/issue/ENG-102"').length).toBe(2);
});

function transcriptOf(html: string): string {
  const start = html.indexOf('<section class="issue-line-section issue-transcript"');
  return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start) + 10);
}

test("Detailed shows the bounded agent transcript and Simple leaves it out", () => {
  expect(transcriptOf(page("ENG-102", "simple"))).toBe("");
  const detailed = transcriptOf(page("ENG-102", "detailed"));
  expect(detailed).toContain("Agent transcript");
  expect(detailed).toContain('href="/dashboard/runs/r-102/transcript"');
  expect(detailed).toContain("edit packages/audit/format/csv.ts");
  expect(detailed.match(/Open full transcript/g)?.length).toBe(1);
  expect(page("ENG-102", "detailed").match(/Open full transcript/g)?.length).toBe(1);
});

function withSession(data: Data): void {
  data.issue!.session = {
    pawsOnly: false,
    mirrorQuestions: true,
    messageItemId: data.issue!.issue.id,
    activities: [],
    questions: [],
  };
}

test("the steer form shows in both views when the session takes a message, above the transcript", () => {
  expect(page("ENG-102", "detailed")).not.toContain("data-steer");
  for (const mode of ["simple", "detailed"] as const) {
    const html = page("ENG-102", mode, (_item, data) => withSession(data));
    expect(html).toContain('data-session-message="ENG-102" data-steer');
    expect(html).toContain(">Steer the agent</label>");
    // The Session section leaves out its own box while the steer form takes the message.
    expect(html.match(/data-session-message=/g)?.length).toBe(1);
  }
  const detailed = page("ENG-102", "detailed", (_item, data) => withSession(data));
  expect(detailed.indexOf("data-steer")).toBeLessThan(detailed.indexOf("issue-transcript-heading"));
  const done = page("ENG-102", "detailed", (item, data) => {
    withSession(data);
    item.state = "completed";
  });
  expect(done).not.toContain("data-steer");
  expect(done).toContain("data-session-message=");
});

test("the transcript warns when disconnected and says when there are no updates", () => {
  const disconnected = transcriptOf(
    page(
      "ENG-102",
      "detailed",
      (item) =>
        void (item.currentPhase = {
          code: "unknown",
          kind: "unknown",
          text: "No report",
        } as StatusItem["currentPhase"]),
    ),
  );
  expect(disconnected).toContain("data-transcript-disconnected");
  const empty = transcriptOf(
    page("ENG-102", "detailed", (_item, data) => {
      for (const run of data.issue!.runs) run.activity = [];
    }),
  );
  expect(empty).toContain("No agent updates yet.");
});

test("an opened output stays open across a refresh of the same snapshot", () => {
  const data = pageData(fullStatusFixture(), { view: "issues", id: "ENG-102" });
  const tool = data.issue!.runs[0]!.activity.findIndex((line) => line.kind === "tool");
  data.issue!.runs[0]!.activity[tool]!.text = "bun test\n1 fail";
  const key = `transcript:r-102:${tool}`;
  const html = (open: boolean) =>
    render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...data,
      issueViewMode: "detailed",
      closeout: { attempt: {}, open: open ? { [`section\n${key}`]: true } : {}, wrap: {} },
    }).content as string;
  expect(html(false)).not.toContain("1 fail");
  expect(html(true)).toContain("1 fail");
  expect(html(true)).toContain(`data-item="${key}"`);
});
