import type { z } from "zod";
import { expect, test } from "bun:test";
import { send, type RouteContract } from "../src/http-contract";
import { costContracts as costs } from "../src/costs";
import { sourceContracts as sources, type IssueSourceListing } from "../src/issue-sources";
import { destinationContracts as alerts } from "../src/alert-destinations";
import { webhookContracts as hooks } from "../src/workspace-webhooks";

const infra = { micros: 0, seconds: 1 };
const dollars = {
  currency: "USD",
  micros: 1,
  estimatedMicros: 0,
  paidMicros: 1,
  includedMicros: 0,
  unknownMicros: 0,
};
const agent = {
  inputTokens: 1,
  outputTokens: 2,
  thoughtTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  totalTokens: 3,
  turns: 1,
  unreported: 0,
  costs: [dollars],
};
const total = { agent, runner: infra, vm: infra };
const entry = { ...total, key: "a", label: "A", scope: "project" };
const budget = { monthlyUsd: 100 };
const state = { enabled: true, last: { status: "sent", at: 1, error: null } };
const sender = "a@example.com";
const email = { ...state, host: "example.com", user: "a", port: 465, sender, recipients: [sender] };
const destinations = {
  adapters: { chat: null, email: null },
  chat: { ...state, service: "teams" },
  email,
};
const events = ["item.failed"];
const subscription = {
  id: "s",
  url: "https://example.com",
  events,
  projectId: null,
  enabled: true,
  verified: true,
};
const delivery = { eventId: "e", type: events[0], status: "queued", attemptedAt: null };
const setup = { state: "issued", expiresAt: 2, events, projectId: null, callbackOrigin: null };
const subscriptions = [{ ...subscription, deliveries: [delivery] }];
const listings = { subscriptions, eventTypes: events, projects: [], setup, receiverHints: [] };
const account = { id: "a", name: null };
const source = { source: "test", label: "Test", state: "connected", problem: null, account };
const query = { from: "2026-01-01", to: "2026-01-31", group: "project", billing: "all" };
const cases: [RouteContract, unknown][] = [
  [costs.costs, { ...query, total, entries: [entry] }],
  [costs.budget, budget],
  [costs.save, budget],
  [sources.list, { sources: [source] }],
  [alerts.list, destinations],
  [alerts.save, destinations],
  [alerts.test, { sent: true }],
  [hooks.list, listings],
  [hooks.revoke, { revoked: true }],
  [hooks.remove, { deleted: true }],
  [hooks.redeem, { workspaceId: "w", subscription: { ...subscription, revision: 2 } }],
];
for (const [op, body] of cases)
  test(op.method + " " + op.path, async () => {
    expect(await send(op, 200, body).json()).toEqual(body);
  });

type SourceListing<T extends { sources: IssueSourceListing[] }> = T;
export type Sources = SourceListing<z.infer<(typeof sources.list.responses)[200]>>;
