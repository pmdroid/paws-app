import { expect, test } from "bun:test";
import { send } from "../src/http-contract";
import { runnerHealthContract } from "../src/runner-health";
import { runnerUsageContract } from "../src/runner-placement";
import { vmHostsListContract } from "../src/vm-hosts";

test("usage retains account, placement and work labels", async () => {
  const body = {
    usage: [
      {
        commandId: "task",
        runnerId: "host",
        runnerName: "Host",
        ownerUserId: "owner",
        itemId: "item",
        runId: "run",
        agent: "agent",
        model: "model",
        resolvedModel: "model",
        role: "reviewer",
        purpose: "work",
        startedAt: 1,
        endedAt: 2,
        outcome: "success",
        outputBytes: 25,
        placementReason: "session_restore",
        accountLabel: "Default",
        accountNamed: true,
        identifier: "PAWS-1",
        title: "Review",
        modelLabel: "Model",
        preferredBecause: "can continue the agent's session",
      },
    ],
  };
  expect(await send(runnerUsageContract, 200, body).json()).toEqual(body);
});
test("VM host lists retain hardware, slot counts and ownership", async () => {
  const body = {
    hosts: [
      {
        id: "host",
        name: "Spare",
        status: "active",
        online: true,
        slots: { used: 1, total: 2 },
        vm: { vcpus: 2, memoryGb: 8, diskGb: 40 },
        addedBy: "Ada",
      },
    ],
  };
  expect(await send(vmHostsListContract, 200, body).json()).toEqual(body);
});
test("health history retains pending and completed checks including optional measurements", async () => {
  const account = {
    accountId: "account",
    bindingId: "binding",
    route: {
      accountId: "account",
      agent: "agent",
      provider: "provider",
      protocol: "openai-chat",
      baseUrl: "https://provider.example.test/v1",
      model: "model",
      revision: 1,
    },
  };
  const common = {
    runnerId: "host",
    workspaceId: "workspace",
    memberId: "owner",
    issuedAt: 1,
    expiresAt: 8,
    account,
  };
  const result = {
    executionId: "01M5GCQ27RE0YMKT767K0P3451",
    commandId: "probe",
    role: "reviewer",
    stopReason: "error",
    timedOut: false,
    cancelled: false,
    interrupted: false,
    authRequired: false,
    agentExited: true,
    sessionId: "session",
    account,
    errorMessage: "Failed",
    failureReason: "out_of_memory",
    identity: { session: "session", model: "model", provider: "provider" },
    tokens: 3,
    agentLimits: [{ window: "day", usedPercent: 1, resetsAt: 5 }],
    usage: {
      tokens: { input: 1, output: 2, total: 3, thought: 1, cachedRead: 1, cachedWrite: 1 },
      cost: { currency: "USD", amount: 1 },
      sessionId: "session",
    },
    handedOver: true,
    handoverFailure: "commit",
    missingObjects: { commit: "a".repeat(40), objects: ["b".repeat(40)] },
    models: [{ id: "model", name: "Model", description: "Fast" }],
    efforts: [{ id: "low", name: "Low" }],
    effort: "low",
    fast: true,
    login: { agent: "agent", authenticated: true, method: "subscription" },
  };
  const body = {
    lastSeenAt: 4,
    checks: [
      {
        command: {
          ...common,
          id: "probe",
          type: "probe",
          profile: { agent: "agent", model: "model", effort: "low", fast: true },
        },
        expiresAt: 8,
        receivedAt: 3,
        result,
      },
      {
        command: { ...common, id: "login", type: "login_check", agent: "agent" },
        expiresAt: 8,
        receivedAt: null,
        result: null,
      },
    ],
  };
  expect(await send(runnerHealthContract, 200, body).json()).toEqual(body);
});
