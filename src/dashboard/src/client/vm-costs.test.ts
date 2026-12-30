import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { waitFor } from "../../../../test/wait-for";
import { unmountReactRoots } from "./react-roots";
import { settleReactWork } from "./settle-react";
import { mountVmCosts } from "./vm-costs";

const GLOBALS = [
  "window",
  "document",
  "Element",
  "HTMLElement",
  "Event",
  "requestAnimationFrame",
] as const;
const host = globalThis as Record<string, unknown>;
const saved = new Map<string, unknown>();
const realFetch = globalThis.fetch;
let window: Window;
let root: HTMLElement;
let calls: string[];
let own: { vms: object[]; allowance: object };
let spend: { month: string; spentUsd: number | null; monthlyLimitUsd: number };

beforeEach(() => {
  window = new Window({ url: "https://paws.example.test/settings/vm-costs" });
  for (const name of GLOBALS) {
    saved.set(name, host[name]);
    host[name] = name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  root = document.body.appendChild(document.createElement("div"));
  calls = [];
  spend = { month: "2026-12", spentUsd: 12.4, monthlyLimitUsd: 50 };
  own = { vms: [], allowance: { inUse: 0, limit: 2, grantEndsAt: null } };
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    return Response.json(path === "/api/runners/issue-vms?own=1" ? own : spend);
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  await settleReactWork();
  await unmountReactRoots();
  globalThis.fetch = realFetch;
  for (const [name, value] of saved) host[name] = value;
  saved.clear();
  await window.happyDOM.close();
});

const shows = (part: string) => waitFor(() => root.textContent?.includes(part), { what: part });

async function open() {
  mountVmCosts(root);
  await shows("This month");
}

test("a member sees what they spent this month and can change nothing", async () => {
  await open();
  await shows("In use");
  expect(root.textContent).toContain("December 2026$12.40 of $50.00");
  expect(
    root.querySelector("form, input, select, textarea, button:not(.ds-help-trigger)"),
  ).toBeNull();
  expect(
    [...root.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
  ).toEqual(["About In use", "About This month"]);
  expect(calls.toSorted()).toEqual([
    "GET /api/runners/issue-vms?own=1",
    "GET /api/settings/issue-vm/own-spend",
  ]);
});

test("a member who reached the limit is sent to an admin", async () => {
  spend = { ...spend, spentUsd: 50 };
  await open();
  expect(root.querySelector("[data-spend-exhausted]")?.textContent).toContain(
    "A workspace admin can raise it.",
  );
});

test("unknown spend shows no zero balance", async () => {
  spend = { ...spend, spentUsd: null };
  await open();
  expect(root.querySelector("[data-spend-unknown]")?.textContent).toContain("on hold");
  expect(root.textContent).not.toContain("$0.00");
});

const vm = (identifier: string, more: object = {}) => ({
  id: identifier,
  own: true,
  provider: "harbor",
  providerLabel: "Harbor Cloud",
  state: "awake",
  identifier,
  title: `Work on ${identifier}`,
  stateSince: Date.now(),
  hostRunnerName: null,
  failure: null,
  spec: null,
  ...more,
});
const vmSection = () => root.querySelector('[aria-label="Your VMs"]')!;

test("a member sees their own VMs and how many they can have, and nobody else's", async () => {
  own.vms = [vm("ACME-1"), vm("ACME-2", { own: false })];
  own.allowance = { inUse: 1, limit: 2, grantEndsAt: null };
  await open();
  await waitFor(() => vmSection().querySelector('[data-own-vm="ACME-1"]'), { what: "the VM list" });
  expect(vmSection().querySelector("[data-vm-allowance]")?.textContent).toBe("1 of 2 in use");
  expect(vmSection().textContent).toContain("ACME-1");
  expect(vmSection().querySelector("[data-own-vm]")?.getAttribute("href")).toBe("/issues/ACME-1");
  expect(vmSection().textContent).not.toContain("ACME-2");
  expect(vmSection().textContent).not.toContain("A workspace admin");
});

test("a limit an admin gave shows until when", async () => {
  own.allowance = { inUse: 3, limit: 4, grantEndsAt: Date.UTC(2099, 0, 31, 12) };
  await open();
  await shows("3 of 4 in use");
  expect(vmSection().textContent).toContain("A workspace admin gave you this limit until");
});

test("a member without a VM learns that an admin must give them one", async () => {
  own.allowance = { inUse: 0, limit: 0, grantEndsAt: null };
  await open();
  await shows("0 of 0 in use");
  expect(vmSection().textContent).toContain("A workspace admin must give you a VM");
});
