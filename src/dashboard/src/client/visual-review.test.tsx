import { openedView, fullStatusFixture, pageData, type FullStatus } from "../../test/fixtures";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { StatusEvidence, StatusVisualReview } from "../contract";
import { render } from "./render";
import { themedMarkup } from "./theme";

const NOW = "2026-10-23T10:00:00.000Z";
const LINK = "https://linear.app/acme/issue/ENG-7/settings#agent-session";

function shot(id: string, commit: string): StatusEvidence {
  return {
    id,
    itemId: "",
    runId: "",
    checkId: "visual-proof",
    attempt: 1,
    kind: "image",
    mediaType: "image/png",
    displayName: `${id}.png`,
    sizeBytes: 2048,
    headCommit: commit,
    publishedAt: "2026-10-23T09:00:00.000Z",
    publisher: "Claude",
  };
}

function round(patch: Partial<StatusVisualReview>): StatusVisualReview {
  return {
    questionId: "q-1",
    checkId: "visual-proof",
    round: 1,
    state: "waiting",
    evidenceIds: ["shot-1"],
    commit: "a".repeat(40),
    askedAt: "2026-10-23T09:00:00.000Z",
    answeredBy: null,
    answeredAt: null,
    feedback: null,
    ...patch,
  };
}

const CHANGES = round({
  state: "changes_requested",
  answeredBy: "Ada Reviewer",
  answeredAt: "2026-10-23T09:10:00.000Z",
  feedback: "Make the save button blue and align the labels.",
});

function fixture(
  reviews: StatusVisualReview[],
  state: "awaiting_input" | "running" | "verifying",
): { snapshot: FullStatus; runId: string } {
  const snapshot = fullStatusFixture();
  snapshot.generatedAt = NOW;
  const run = snapshot.runs[0]!;
  const item = snapshot.items.find((entry) => entry.id === run.itemId)!;
  item.state = state;
  item.owner = "Ada Reviewer";
  item.visualReviews = reviews;
  run.state = state === "awaiting_input" ? "awaiting_input" : "running";
  snapshot.verdicts = snapshot.verdicts.filter((verdict) => verdict.itemId !== item.id);
  snapshot.evidence = [shot("shot-1", "a".repeat(40)), shot("shot-2", "b".repeat(40))].map(
    (entry) => ({ ...entry, itemId: item.id, runId: run.id }),
  );
  snapshot.questions = reviews.some((review) => review.state === "waiting")
    ? [
        {
          id: reviews.at(-1)!.questionId,
          itemId: item.id,
          runId: run.id,
          title: "Visual review: accept, or describe the changes you want.",
          body: "Visual review: accept, or describe the changes you want.",
          context: "",
          kind: "decision",
          urgency: "blocking",
          options: ["Accept", "Request changes"],
          recommendedOption: null,
          answerable: false,
          askedAt: NOW,
          claimedBy: null,
          links: [{ label: "Answer in Linear", href: LINK }],
        },
      ]
    : [];
  return { snapshot, runId: run.id };
}

function runPage(snapshot: FullStatus, runId: string): string {
  return render({
    phase: "ready",
    error: null,
    engineUrl: null,
    closeout: openedView(),
    ...pageData(snapshot, {
      view: "issues",
      id: snapshot.runs.find((run) => run.id === runId)!.itemId,
    }),
  }).content;
}

function classNames(html: string, marker: string): string[] {
  return [...html.matchAll(/class="([^"]*)"/g)]
    .map((match) => match[1] ?? "")
    .filter((value) => value.split(/\s+/).includes(marker));
}

function steps(html: string): string[] {
  return [...html.matchAll(/<li class="run-step[^"]*"([^>]*)>(.*?)<\/li>/g)].map(
    ([, attributes, body]) => {
      return `${attributes!.includes('aria-current="step"') ? "Current: " : ""}${body!
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()}`;
    },
  );
}

const waiting = () => fixture([round({})], "awaiting_input");
const accepted = () =>
  fixture(
    [
      CHANGES,
      round({
        questionId: "q-2",
        round: 2,
        state: "accepted",
        evidenceIds: ["shot-2"],
        commit: "b".repeat(40),
        answeredBy: "Ada Reviewer",
        answeredAt: "2026-10-23T09:40:00.000Z",
      }),
    ],
    "verifying",
  );
const changes = () => fixture([CHANGES], "running");
const APPROVED = round({
  state: "stale",
  answeredBy: "Ada Reviewer",
  answeredAt: "2026-10-23T09:10:00.000Z",
});
const FROM_ROUND_1 = {
  fromEvidenceId: "shot-1",
  approvalId: "q-1",
  approvedBy: "Ada Reviewer",
  approvedAt: "2026-10-23T09:10:00.000Z",
};
const carried = () =>
  fixture(
    [
      APPROVED,
      round({
        questionId: "carry_1",
        state: "accepted",
        evidenceIds: ["shot-2"],
        commit: "b".repeat(40),
        askedAt: "2026-10-23T09:50:00.000Z",
        answeredBy: "Ada Reviewer",
        answeredAt: "2026-10-23T09:50:00.000Z",
        carried: [{ ...FROM_ROUND_1, evidenceId: "shot-2", match: "similar" }],
      }),
    ],
    "verifying",
  );
const partlyCarried = () =>
  fixture(
    [
      APPROVED,
      round({
        questionId: "q-2",
        round: 2,
        evidenceIds: ["shot-1", "shot-2"],
        carried: [{ ...FROM_ROUND_1, evidenceId: "shot-1", match: "identical" }],
      }),
    ],
    "awaiting_input",
  );

describe("visual review on the run page", () => {
  test("desktop, waiting: a Visual review step with its round, the status glyph and an Answer in Linear link", () => {
    const { snapshot, runId } = waiting();
    const html = runPage(snapshot, runId);
    expect(steps(html)).toEqual([
      "Queued",
      "Current: Working visual review · round 1",
      "Closeout",
      "Waiting for CI",
      "Merge queue",
      "Merged",
    ]);
    expect(html).toContain("Awaiting input");
    expect(html).not.toContain(">awaiting_input<");
    expect(html.match(/class="issue-blocking"/g)).toHaveLength(1);
    expect(html).toContain("Waiting for Ada Reviewer or the project lead · round 1");
    expect(html).toContain(`href="${LINK}"`);
    expect(html).toContain("Answer in Linear");
    expect(html).toContain("shot-1.png · Sent to Linear");
    expect(html.match(/Visual review: accept, or describe/g)).toBeNull();
  });

  test("desktop, accepted: who accepted, when, every round's feedback and the commit that addressed it", () => {
    const { snapshot, runId } = accepted();
    const html = runPage(snapshot, runId);
    expect(steps(html)).toEqual([
      "Queued",
      "Working visual review · round 2",
      "Current: Closeout",
      "Waiting for CI",
      "Merge queue",
      "Merged",
    ]);
    expect(html).toContain("Accepted by Ada Reviewer · 20m ago");
    expect(html).toContain("Ada Reviewer requested changes · 50m ago");
    expect(html).toContain("Make the save button blue and align the labels.");
    expect(html).toContain('Addressed in <span class="mono">bbbbbbb</span>, sent as round 2.');
    expect(html).toContain("shot-1.png · Superseded");
    expect(html).toContain("shot-2.png · Accepted");
    expect(html.indexOf("Round 2")).toBeLessThan(html.indexOf("Round 1"));
    expect(html).not.toContain("Waiting for visual review");
  });

  test("desktop, changes requested: the agent works on the feedback and the review step waits", () => {
    const { snapshot, runId } = changes();
    const html = runPage(snapshot, runId);
    expect(steps(html)).toEqual([
      "Queued",
      "Current: Working visual review · round 1",
      "Closeout",
      "Waiting for CI",
      "Merge queue",
      "Merged",
    ]);
    expect(html).toMatch(/ds-glyph-human[^]*?<\/svg>Changes requested<\/span>/);
    expect(html).toContain("The agent is addressing these changes.");
    expect(html).toContain("shot-1.png · Superseded");
  });

  test("waiting: the run page holds the drawing entry for the open question", () => {
    const { snapshot, runId } = waiting();
    expect(runPage(snapshot, runId)).toContain(
      '<div id="review-draw" data-question="q-1" hidden></div>',
    );
    const { snapshot: done, runId: doneRun } = changes();
    expect(runPage(done, doneRun)).not.toContain('id="review-draw"');
  });

  test("changes requested with marks: each marked screenshot shows next to its original", () => {
    const { snapshot, runId } = fixture(
      [{ ...CHANGES, marks: [{ id: "mark-1", evidenceId: "shot-1" }] }],
      "running",
    );
    const html = runPage(snapshot, runId);
    expect(html).toContain('href="/api/evidence/mark-1"');
    expect(html).toContain('alt="Marked shot-1.png"');
    expect(html).toContain("shot-1.png · Marked by the reviewer");
    expect(html.indexOf("shot-1.png · Superseded")).toBeLessThan(
      html.indexOf("shot-1.png · Marked by the reviewer"),
    );
  });

  test("a round asked with republished copies shows only the latest copy of each screenshot", () => {
    const { snapshot, runId } = fixture(
      [round({ evidenceIds: ["shot-1", "copy-1", "shot-2"] })],
      "awaiting_input",
    );
    const first = snapshot.evidence![0]!;
    snapshot.evidence!.push({ ...first, id: "copy-1", publishedAt: "2026-10-23T09:30:00.000Z" });
    const html = runPage(snapshot, runId);
    expect(html.match(/shot-1\.png · Sent to Linear/g)).toHaveLength(1);
    expect(html).toContain('href="/evidence/copy-1"');
    expect(html).not.toContain('href="/evidence/shot-1"');
  });

  test("carried over: the review passes and names the approval it came from", () => {
    const { snapshot, runId } = carried();
    const html = runPage(snapshot, runId);
    expect(steps(html)).toContain("Working visual review · round 1");
    expect(html).toContain("Carried over from Ada Reviewer's approval in round 1 · 50m ago");
    expect(html).toContain("look the same as the ones Ada Reviewer accepted");
    expect(html).toContain("<b>Carried over</b>");
    expect(html).toContain("Approved by Ada Reviewer · 50m ago");
    expect(html).toContain("shot-2.png · Looks the same since Ada Reviewer&#39;s approval");
    expect(html).not.toContain("Waiting for visual review");
  });

  test("partly carried over: only the changed screen waits, the unchanged one says why", () => {
    const { snapshot, runId } = partlyCarried();
    const html = runPage(snapshot, runId);
    expect(html).toContain("Waiting for Ada Reviewer or the project lead · round 2");
    expect(html).toContain("shot-1.png · Unchanged since Ada Reviewer&#39;s approval");
    expect(html).toContain("shot-2.png · Sent to Linear");
  });

  test("a run without a visual review has no visual review step", () => {
    const { snapshot, runId } = fixture([], "running");
    const html = runPage(snapshot, runId);
    expect(steps(html)).toHaveLength(6);
    expect(html).not.toContain('class="visual-review');
  });

  test("390 px: every state wraps and breaks instead of widening the page", () => {
    for (const { snapshot, runId } of [waiting(), accepted(), changes(), carried()]) {
      const html = renderToStaticMarkup(<>{themedMarkup(runPage(snapshot, runId))}</>);
      expect(classNames(html, "visual-review-round").length).toBeGreaterThan(0);
      for (const value of classNames(html, "row")) expect(value).toContain("flex-wrap");
    }
    const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");
    expect(css).toMatch(
      /\.journey-stepper \{[^}]*grid-template-columns: repeat\(6, minmax\(0, 1fr\)\);/,
    );
    expect(css).toMatch(/\.issue-page \{[^}]*overflow-wrap:anywhere/);
    expect(css).toContain(".evidence-more {\n  display: grid;");
    expect(css).toMatch(/\.visual-review \{[^}]*min-width: 0;/);
    expect(css).toMatch(/\.visual-review-line \{[^}]*flex-wrap: wrap;/);
    expect(css).toMatch(/\.visual-review-feedback \{[^}]*overflow-wrap: anywhere;/);
  });
});

describe("visual review asked with a link", () => {
  function linkAsked() {
    const { snapshot, runId } = fixture(
      [
        { ...CHANGES, marks: [{ id: "m-1", evidenceId: "shot-1" }] },
        round({
          questionId: "q-2",
          round: 2,
          evidenceIds: ["shot-1", "shot-2"],
          commit: "b".repeat(40),
        }),
      ],
      "verifying",
    );
    const question = snapshot.questions[0]!;
    question.links = [];
    question.linkAsk = {
      kind: "screenshots",
      head: "4b317d5".padEnd(40, "0"),
      title: "The screens of 4b317d5 need your visual review.",
      detail: "2 changed screens for visual-proof: shot-1.png, shot-2.png.",
      link: "https://paws.example/status/issues/ENG-102#visual-review",
    };
    return { snapshot, runId };
  }

  test("the card shows every changed screen large, the earlier round and the three decisions", () => {
    const { snapshot, runId } = linkAsked();
    const html = runPage(snapshot, runId);
    expect(html).toContain('<section id="visual-review" class="visual-review visual-review-ask"');
    expect(html).toContain("<span>visual-proof</span><span>Round 2</span>");
    expect(html).toMatch(/ds-glyph-awaiting[^]*?<\/svg>Needs you<\/span>/);
    expect(html.match(/class="visual-review-frame"/g)).toHaveLength(2);
    expect(html).toContain('data-review-draw="q-2" data-review-shot="1" data-evidence-id="shot-2"');
    expect(html).toContain("Changes requested by Ada Reviewer · 1 mark, addressed in");
    expect(html).toContain('value="approve">Approve 4b317d5</button>');
    expect(html).toContain('value="changes">Request changes</button>');
    expect(html).toContain('data-visual-review-stop="');
    expect(html).toContain("A reply in Linear never approves; it requests changes.");
    expect(html).toContain("any other new commit asks again");
    // The Linear answer link is gone: Linear only carries the link ask.
    expect(html).not.toContain("Answer in Linear");
  });

  test("the overview lists it under Needs you with Review screenshots", () => {
    const { snapshot } = linkAsked();
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      ...pageData(snapshot, { view: "overview" }),
    }).content;
    expect(html).toContain("2 changed screens for visual-proof: shot-1.png, shot-2.png.");
    expect(html).toContain("#visual-review");
    expect(html).toMatch(/aria-label="Review screenshots: [^"]+">Review<\/a>/);
  });
});
