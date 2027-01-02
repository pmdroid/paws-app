import { afterEach, expect, test } from "bun:test";
import { bundledAgents } from "../../../../test/installed-agents-fixture";
import { agentSummary, vmSummary } from "./account-summary";
import {
  setPersonalAgents,
  userSettingsPages,
  settingsRedirect,
  setSettingsAdmin,
} from "./settings-pages";
import { setWorkspaceReader, preferenceKey } from "./workspace-identity";
import type { SetupResponse } from "../contract";

afterEach(() => {
  setPersonalAgents(true, true);
  setSettingsAdmin(false);
  setWorkspaceReader("");
});
const setup: SetupResponse = {
  role: "member",
  codeHost: true,
  issueVms: true,
  agent: true,
  delegated: true,
  issueVmAllowance: true,
  vmProviders: ["host"],
};
const agents = { admin: false, agents: bundledAgents };
test("personal sign-in follows the payer for both roles and removes unavailable direct links", () => {
  for (const admin of [true, false]) {
    setSettingsAdmin(admin);
    setPersonalAgents(false, true);
    expect(userSettingsPages().map((p) => p.id)).toEqual(["account", "connections", "vm-costs"]);
    expect(settingsRedirect("/settings/agent-accounts")).toBe("/settings/account");
    setPersonalAgents(true, true);
    expect(settingsRedirect("/settings/agent-accounts")).toBeNull();
    expect(userSettingsPages().length).toBe(4);
    setPersonalAgents(true, false);
    expect(settingsRedirect("/settings/agent-accounts")).toBe("/settings/account");
  }
});
test("theme and issue preferences stay with the same workspace member across a role change", () => {
  for (const key of ["paws.appearance", "paws.issueViewMode"]) {
    const preference = (user: string, workspace: string, role: string) => {
      setWorkspaceReader(JSON.stringify([user, workspace, role]), true);
      return preferenceKey(key);
    };
    const alice = preference("alice", "one", "member");
    expect(preference("alice", "two", "member")).not.toBe(alice);
    expect(preference("bob", "one", "member")).not.toBe(alice);
    expect(preference("alice", "one", "admin")).toBe(alice);
  }
});
test("account attention takes priority over other successful sign-ins", () => {
  const agent = bundledAgents[0]!;
  const listing = {
    accounts: [
      {
        id: "1",
        agent: agent.id,
        credential: { refreshedAt: 20, runner: null },
        usage: null,
        extraUsage: false,
        signingIn: false,
      },
    ],
  };
  expect(agentSummary(setup, agents, listing).label).toBe("1 ready");
  expect(
    agentSummary(
      { ...setup, accountNeeds: [{ agent: agent.id, state: "expired", type: "either" }] },
      agents,
      listing,
    ).label,
  ).toBe("Sign-in expired");
  expect(agentSummary(setup, agents, { ...listing, offAgents: [agent.id] }).label).toBe(
    "Not connected",
  );
});
test("a missing spend never looks healthy and a reached budget overrides spare capacity", () => {
  const spend = { month: "2026-08", monthlyLimitUsd: 10, spentUsd: null };
  const machines = { allowance: { inUse: 1, limit: 2 } };
  expect(vmSummary(spend, machines).label).toBe("Spend unavailable");
  expect(vmSummary({ ...spend, spentUsd: 10 }, machines).label).toBe("Budget reached");
  expect(vmSummary({ ...spend, spentUsd: 2 }, machines).detail).toBe(
    "$2.00 of $10.00 this month · 1 of 2 in use",
  );
  expect(vmSummary({ ...spend, spentUsd: 2 }, { allowance: { inUse: 2, limit: 2 } }).label).toBe(
    "At capacity",
  );
});
