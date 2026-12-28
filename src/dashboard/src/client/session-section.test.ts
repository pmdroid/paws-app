import { expect, test } from "bun:test";
import type { StatusSessionTimeline } from "../contract";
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
