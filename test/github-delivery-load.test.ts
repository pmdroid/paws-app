import { expect, test } from "bun:test";
import { deliveries, summarizeStep } from "../scripts/github-delivery-load";

test("the seed repeats the event sequence, payloads and repository mix", () => {
  const sequence = (seed: number) => {
    const source = deliveries(seed);
    return Array.from({ length: 1_000 }, () => source.next().value);
  };
  const samples = sequence(3505);
  expect(samples).toEqual(sequence(3505));
  expect(samples).not.toEqual(sequence(3506));
  expect(new Set(samples.map((sample) => sample.deliveryId)).size).toBe(samples.length);
  const expected = { check_run: 60, status: 15, push: 10, pull_request: 10, issue_comment: 5 };
  for (const [event, percent] of Object.entries(expected)) {
    const actual = samples.filter((sample) => sample.event === event).length / 10;
    expect(Math.abs(actual - percent)).toBeLessThanOrEqual(2);
  }
  const matched = samples.filter((sample) => JSON.parse(sample.payload).repository.id <= 50);
  expect(matched).toHaveLength(100);
});

const calls = { run: 32, transaction: 20, commentWait: 21, appId: 1, ignoredComments: 1 };
const samples = Array.from({ length: 20 }, (_, i) => ({ status: 200, ms: (20 - i) * 10 }));

test("the step report computes nearest-rank percentiles and calls per delivery", () => {
  expect(summarizeStep(10, 2, samples, calls, 60)).toEqual({
    rate: 10,
    seconds: 2,
    sent: 20,
    non200: {},
    responseMs: { p50: 100, p95: 190, max: 200 },
    callsPerDelivery: {
      run: 1.6,
      transaction: 1,
      commentWait: 1.05,
      appId: 0.05,
      ignoredComments: 0.05,
    },
    githubDeliveryRows: 60,
    passed: true,
  });
});

test("one non-200, a timeout, a missing count or p95 at the threshold fails a step", () => {
  expect(summarizeStep(10, 2, samples, calls, null).passed).toBe(false);
  expect(
    summarizeStep(10, 2, [{ status: 503, ms: 10 }, ...samples.slice(1)], calls, 59),
  ).toMatchObject({ non200: { 503: 1 }, passed: false });
  expect(
    summarizeStep(10, 2, [{ status: "timeout", ms: 8_000 }, ...samples.slice(1)], calls, 59),
  ).toMatchObject({ non200: { timeout: 1 }, responseMs: { p95: 190 }, passed: false });
  expect(
    summarizeStep(
      10,
      2,
      [{ status: 200, ms: 1_000 }, { status: 200, ms: 1_001 }, ...samples.slice(2)],
      calls,
      60,
    ),
  ).toMatchObject({ responseMs: { p95: 1_000, max: 1_001 }, passed: false });
});
