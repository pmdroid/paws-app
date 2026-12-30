import { expect, test } from "bun:test";
import type { z } from "zod";
import type { WorkItemState } from "../src/core";
import { findingContract as finding } from "../src/finding-issues";
import { startContract as start, dismissContract as dismiss } from "../src/follow-ups";
import { send } from "../src/http-contract";
import {
  answerContract as answer,
  linkContract as link,
  needsInputContract as needs,
  type NeedsInputList,
} from "../src/questions";
import { messageContract as message } from "../src/session-controls";

type Matches<Expected, Actual extends Expected> = Actual;
type FollowUp = { identifier: string; state: WorkItemState; started: boolean };
type Sent = { ok: true; queued?: true };
export type SessionResponses = [
  Matches<Sent, z.infer<(typeof answer.responses)[200]>>,
  Matches<Sent, z.infer<(typeof link.responses)[200]>>,
  Matches<NeedsInputList, z.infer<(typeof needs.responses)[200]>>,
  Matches<Sent, z.infer<(typeof message.responses)[200 | 202]>>,
  Matches<FollowUp, z.infer<(typeof start.responses)[200]>>,
  Matches<FollowUp, z.infer<(typeof dismiss.responses)[200]>>,
  Matches<
    { identifier: string; url: string | null; filed: boolean },
    z.infer<(typeof finding.responses)[200]>
  >,
];
const work = { itemId: "item", itemKey: "PAWS-1", title: "Review" };
const pending = {
  count: 1,
  items: [{ ...work, questionId: "question", wait: "question", askedAt: 1 }],
  results: [{ ...work, state: "completed", endedAt: 2 }],
};
const identifier = "PAWS-2";
for (const [contract, status, body] of [
  [answer, 200, { ok: true, queued: true }],
  [link, 200, { ok: true }],
  [needs, 200, pending],
  [message, 202, { ok: true, queued: true }],
  [message, 200, { ok: true }],
  [start, 200, { identifier, state: "queued", started: true }],
  [dismiss, 200, { identifier, state: "cancelled", started: false }],
  [start, 409, { error: "Changed", reason: "changed" }],
  [dismiss, 403, { error: "Forbidden", reason: "actor" }],
  [finding, 200, { identifier, url: "https://paws.test/work/PAWS-2", filed: true }],
] as const)
  test(`${contract.path} preserves the ${status} response`, async () => {
    expect(await send(contract, status, body).json()).toEqual(body);
  });
