import { expect, test } from "bun:test";
import type { z } from "zod";
import { visualReviewChanges } from "../src/evidence";
import { send } from "../src/http-contract";

type Responses = typeof visualReviewChanges.responses;
type Matches<Expected, Actual extends Expected> = Actual;
export type ReviewResponses = [
  Matches<{ ok: true; marks: number }, z.infer<Responses[200]>>,
  Matches<{ error?: string }, z.infer<Responses[400 | 401 | 403 | 409 | 413]>>,
];

test("the review response keeps the mark count and excludes screenshot data", async () => {
  const body = { ok: true, marks: 2 };
  const response = send(visualReviewChanges, 200, { ...body, files: ["marked.png"] });
  expect(await response.json()).toEqual(body);
  const stale = { error: "This review is no longer waiting. Refresh the run." };
  expect(await send(visualReviewChanges, 409, stale).json()).toEqual(stale);
});
