import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  claimNextIssueProviderEventSteps,
  commitDashboardStartSteps,
  commitIssueProviderEventsSteps,
  issueProviderEventKey,
  issueProviderEventSteps,
  settleIssueProviderEventSteps,
  type IssueProviderEventInsert,
} from "../src/db";
import { tempStore } from "./pglite";

let store: Awaited<ReturnType<typeof tempStore>>;
beforeEach(async () => {
  store = await tempStore();
});
afterEach(async () => {
  await store.close();
});

const start: IssueProviderEventInsert = {
  instance: "linear",
  eventId: "session",
  event: "start_requested",
  externalId: "issue",
  key: "ENG-1",
  actorId: "ada",
  occurredAtMs: 1,
};
const key = issueProviderEventKey(start.instance, start.eventId);
const read = () => store.db.run((q) => issueProviderEventSteps(q, key));
const webhook = (event = start) =>
  store.db.run((q) =>
    commitIssueProviderEventsSteps(q, [event], {
      source: "webhook",
      deliveryId: "dashboard",
      now: 2,
    }),
  );
const dashboard = (event = start) => store.db.run((q) => commitDashboardStartSteps(q, event, 3));
const claim = () =>
  store.db.run((q) =>
    claimNextIssueProviderEventSteps(q, { owner: "worker", now: 4, leaseMs: 100 }),
  );
const settle = (error?: string) =>
  store.db.run((q) =>
    settleIssueProviderEventSteps(q, key, {
      owner: "worker",
      outcome: error ? "refused" : "handled",
      now: 5,
      ...(error ? { error } : {}),
    }),
  );
const marker = { source: "poll", deliveryId: "dashboard", actorId: "ada", outcome: null };
const refusal = "Issue was not delegated.";

test("a later webhook may add a missing actor but cannot erase a dashboard start", async () => {
  await dashboard({ ...start, actorId: null });
  await webhook({ ...start, externalId: "another" });
  expect((await read())?.actorId).toBeNull();
  await webhook();
  expect(await claim()).toMatchObject(marker);
  await settle();
  expect(await dashboard()).toBe(false);
  expect(await claim()).toBeNull();
});

test("a mismatched issue or actor cannot promote a webhook, even one named dashboard", async () => {
  await webhook();
  expect(await dashboard({ ...start, externalId: "other" })).toBe(false);
  expect(await dashboard({ ...start, actorId: "other" })).toBe(false);
  expect(await claim()).toMatchObject({ source: "webhook", actorId: "ada" });
  await settle("Unknown actor.");
  expect(await dashboard()).toBe(false);
  expect(await claim()).toBeNull();
});

test("a prior delegation refusal can be promoted without losing its actor", async () => {
  await webhook();
  await claim();
  await settle(refusal);
  expect(await read()).toMatchObject({ outcome: "refused", lastError: refusal });
  await dashboard({ ...start, actorId: null });
  expect(await claim()).toMatchObject(marker);
});

test("an in-flight delegation refusal releases the lease for a promoted start", async () => {
  await webhook();
  await claim();
  await dashboard();
  expect(await claim()).toBeNull();
  await settle(refusal);
  expect(await claim()).toMatchObject({ ...marker, lastError: null });
  await settle();
  expect(await claim()).toBeNull();
});
