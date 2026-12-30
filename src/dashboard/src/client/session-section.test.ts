import { expect, test } from "bun:test";
import type { StatusSessionTimeline } from "../contract";
import { transcriptPreview } from "./issue-transcript";
import { sessionSection } from "./session-section";

const page = (session: Partial<StatusSessionTimeline>) =>
  sessionSection({
    ...{ pawsOnly: true, mirrorQuestions: false, activities: [], questions: [] },
    ...session,
  });

test("the session says where its questions stay, by the name of its tracker", () => {
  expect(page({ tracker: "Boards" })).toContain(
    "Questions stay in Paws and are not posted to Boards.",
  );
  expect(page({ tracker: "Linear", pawsOnly: false })).toContain("are not posted to Linear.");
  expect(page({})).toContain("This work has no issue, so its questions and answers stay in Paws.");
  expect(page({ tracker: "Linear", mirrorQuestions: true })).not.toContain("stay in Paws");
});

test("finished work of a tracker offers Start fresh and no plain message", () => {
  const fresh = page({ tracker: "Boards", messageItemId: "item-1", startFresh: true });
  expect(fresh).toContain("Start fresh");
  expect(fresh).not.toContain("Send message");
  expect(page({ tracker: "Boards", messageItemId: "item-1" })).toContain("Send");
});

test("session and transcript notes link only to a dashboard decision", () => {
  const at = "2026-10-09T22:01:00.000Z";
  const session: StatusSessionTimeline = {
    pawsOnly: true,
    mirrorQuestions: false,
    questions: [],
    activities: [
      "[Start work](/dashboard/issues/ENG-1)",
      "[Review the commit](/dashboard/issues/ENG-2#risk)",
      "[Open](https://other.example)",
      "[Open](/dashboard/issues/../settings)",
    ].map((body) => ({ at, kind: "thought", body })),
  };
  const transcript = transcriptPreview({
    run: undefined,
    disconnected: false,
    transcriptHref: null,
    open: () => false,
    plain: (text) => text,
    session,
    filters: ["messages"],
  });
  for (const html of [page(session), transcript]) {
    expect(html).toContain('href="/dashboard/issues/ENG-1">Start work</a>');
    expect(html).toContain('href="/dashboard/issues/ENG-2#risk">Review the commit</a>');
    expect(html).not.toContain('href="https://other.example');
    expect(html).not.toContain('href="/dashboard/issues/../');
  }
});
