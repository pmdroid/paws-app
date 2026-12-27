import { expect, test } from "bun:test";
import { activityDetail } from "../src/loop";

test("activityDetail gives the least detailed level at which each activity posts", () => {
  expect(activityDetail("elicitation", "question:q1")).toBe("quiet");
  expect(activityDetail("error", "error:item:1")).toBe("quiet");
  for (const key of ["pull-request-ready:i:0", "merged:i:0", "closed:i:0", "command:stop:1"])
    expect(activityDetail("response", key)).toBe("quiet");
  expect(activityDetail("response", "paws-answer:q1")).toBe("quiet");
  expect(activityDetail("response", "reply:i:1")).toBe("quiet");
  expect(activityDetail("response", "pull-review:9")).toBe("quiet");
  expect(activityDetail("thought", "turn:ack:a1")).toBe("quiet");
  expect(activityDetail("thought", "understood:i")).toBe("quiet");
  expect(activityDetail("thought", "fresh-budget:i:2")).toBe("quiet");
  expect(activityDetail("thought", "item:wait:81:keep:1")).toBe("quiet");
  expect(activityDetail("thought", "run:keep:1")).toBe("quiet");
  expect(activityDetail("thought", "update:i:r:1:1")).toBe("detailed");
  expect(activityDetail("thought", "closeout-fault:i:1")).toBe("standard");
  expect(activityDetail("thought", "queued:i")).toBe("standard");
  expect(activityDetail("thought", "pull-request-opened:i")).toBe("standard");
  expect(activityDetail("action", "run:acp:1")).toBe("standard");
});
