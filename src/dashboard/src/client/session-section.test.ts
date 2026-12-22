import { describe, expect, test } from "bun:test";
import { fullStatusFixture, openedView, pageData } from "../../test/fixtures";
import type { StatusSessionTimeline } from "../contract";
import { render } from "./render";
import { SESSION_SECTION_LIMIT, sessionSection } from "./session-section";

function timeline(patch: Partial<StatusSessionTimeline> = {}): StatusSessionTimeline {
  return {
    pawsOnly: false,
    mirrorQuestions: true,
    activities: [
      { kind: "thought", body: "Reading the <config> loader", at: "2026-12-21T09:00:00.000Z" },
      { kind: "response", body: "Opened the pull request", at: "2026-12-21T09:20:00.000Z" },
    ],
    questions: [
      {
        id: "q-1",
        body: "Keep the old flag?",
        status: "answered",
        answer: "Keep it for one release",
        answeredByName: "Ada",
        askedAt: "2026-12-21T09:10:00.000Z",
        answeredAt: "2026-12-21T09:15:00.000Z",
      },
    ],
    ...patch,
  };
}

describe("session section", () => {
  test("shows activities and questions in time order with who answered", () => {
    const html = sessionSection(timeline());
    expect(html).toContain('<h2 id="issue-session-heading">Session</h2>');
    expect(html).toContain("Reading the &lt;config&gt; loader");
    const note = html.indexOf("Reading the");
    const question = html.indexOf("Keep the old flag?");
    const update = html.indexOf("Opened the pull request");
    expect(note).toBeLessThan(question);
    expect(question).toBeLessThan(update);
    expect(html).toContain("Question, answered");
    expect(html).toContain("Ada answered");
    expect(html).toContain("Keep it for one release");
    expect(html).not.toContain("data-session-mirror-note");
  });

  test("says when questions stay in Paws", () => {
    expect(sessionSection(timeline({ mirrorQuestions: false }))).toContain(
      "Questions stay in Paws and are not posted to the Linear agent session.",
    );
    expect(sessionSection(timeline({ pawsOnly: true, activities: [], questions: [] }))).toContain(
      "This work has no Linear issue, so its questions and answers stay in Paws.",
    );
  });

  test("renders nothing for an empty mirrored session and keeps only the latest entries", () => {
    expect(sessionSection(undefined)).toBe("");
    expect(sessionSection(timeline({ activities: [], questions: [] }))).toBe("");
    const activities = Array.from({ length: SESSION_SECTION_LIMIT + 5 }, (_, index) => ({
      kind: "action" as const,
      body: `step ${index}`,
      at: new Date(Date.UTC(2026, 11, 21, 9, index)).toISOString(),
    }));
    const html = sessionSection(timeline({ activities, questions: [] }));
    expect(html).not.toContain(">step 4<");
    expect(html).toContain(">step 5<");
    expect(html).toContain(
      `Showing the latest ${SESSION_SECTION_LIMIT} of ${SESSION_SECTION_LIMIT + 5} entries.`,
    );
  });

  test("the issue page shows the Session section", () => {
    const snapshot = fullStatusFixture();
    const route = { view: "issues", id: "ENG-102" } as const;
    const data = pageData(snapshot, route);
    const html = render({
      phase: "ready",
      error: null,
      engineUrl: null,
      closeout: openedView(),
      ...data,
      issue: { ...data.issue!, session: timeline({ pawsOnly: true }) },
    }).content;
    expect(html).toContain("data-issue-session");
    expect(html).toContain("This work has no Linear issue");
  });

  test("offers a message box, and Start fresh on finished work with a session or no source", () => {
    expect(sessionSection(timeline())).not.toContain("data-session-message");
    const running = sessionSection(timeline({ messageItemId: "item-<1>", startFresh: false }));
    expect(running).toContain('data-session-message="item-&lt;1&gt;"');
    expect(running).toContain(">Send</button>");
    expect(running).not.toContain("Start fresh");
    const finished = sessionSection(timeline({ messageItemId: "item-1", startFresh: true }));
    expect(finished).toContain(">Send</button>");
    expect(finished).toContain('value="fresh"');
    // Finished native work has no running agent to receive a message, only Start fresh.
    const nativeFinished = sessionSection(
      timeline({ pawsOnly: true, messageItemId: "item-1", startFresh: true }),
    );
    expect(nativeFinished).not.toContain(">Send</button>");
    expect(nativeFinished).toContain('value="fresh"');
    // An empty session still shows the box, so the first message can be sent.
    expect(
      sessionSection(timeline({ activities: [], questions: [], messageItemId: "item-1" })),
    ).toContain("data-session-message");
  });
});
