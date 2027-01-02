import { handleCodeHostWebhook } from "../src/server/code-host-webhook";
import type { CodeHostDelivery } from "../src/plugins";
import { expect, test } from "bun:test";
import { activeCodeHost, CODE_HOST_PARTS, hostPart, type CodeHostPart } from "../src/code-host";
import { createFakeCodeHost, runCodeHostContract, type CodeHostPlugin } from "../src/plugins";
import { codeHostContract } from "./code-host-contract";

codeHostContract("fake", ({ checks = [], required = [], fault, refuses, conflict } = {}) => {
  const host = createFakeCodeHost({
    checks,
    rules: {
      requiredChecks: required,
      queue: refuses === "queue",
      upToDate: refuses === "behind",
    },
  });
  Object.assign(host.remote, {
    fault: fault ?? null,
    behind: refuses === "behind",
    mergeAllowed: refuses !== "not_allowed",
    conflict: conflict ?? false,
  });
  return host;
});

test("the fake host names every part that it lacks", () => {
  const { plugin, context, connection } = createFakeCodeHost();
  const host = plugin.host(context, connection);
  const parts = Object.keys(CODE_HOST_PARTS) as CodeHostPart[];
  expect(parts.filter((part) => "state" in hostPart(host, part))).toEqual(
    parts.filter((part) => part !== "setLabels" && part !== "checkReport"),
  );
  expect(hostPart(host, "setLabels")).toBe(host.setLabels!);
});

test("the contract finds an incomplete part and a merge of an old head", async () => {
  const fake = createFakeCodeHost();
  const host = fake.plugin.host(fake.context, fake.connection);
  const plugin: CodeHostPlugin = {
    ...fake.plugin,
    host: () => ({
      ...host,
      threads: { list: async () => ({ known: true, value: [] }) } as never,
      merge: async () => ({ outcome: "merged", commit: "0".repeat(40) }),
    }),
  };
  const checks = await runCodeHostContract({ ...fake, plugin });
  expect(checks.filter(({ ok }) => !ok)).toEqual([
    {
      name: "each optional part is complete or left out",
      ok: false,
      detail: "threads lacks reply()",
    },
    {
      name: "it never merges an old head or an old base",
      ok: false,
      detail: "an old head gave merged",
    },
    {
      name: "it merges the exact head",
      ok: false,
      detail: "the change doesn't read as merged",
    },
  ]);
});

test("a code host that still offers the agent a token loads, and nothing asks it for one", async () => {
  const fake = createFakeCodeHost();
  const asked: string[] = [];
  const plugin: CodeHostPlugin = {
    ...fake.plugin,
    host: (context, connection) =>
      Object.assign(fake.plugin.host(context, connection), {
        async agentReadToken(repository: string) {
          asked.push(repository);
          throw new Error("No runner gets a token.");
        },
      }),
  };
  expect(activeCodeHost([plugin])).toBe(plugin);
  const checks = await runCodeHostContract({ ...fake, plugin });
  expect(checks.filter(({ ok }) => !ok)).toEqual([]);
  expect(asked).toEqual([]);
});

test("Paws has one code host or none", () => {
  const { plugin } = createFakeCodeHost();
  expect(activeCodeHost([])).toBeNull();
  expect(activeCodeHost([plugin])).toBe(plugin);
  expect(() => activeCodeHost([plugin, plugin])).toThrow('Duplicate plugin "fake-host"');
  const second = { ...plugin, definition: { ...plugin.definition, name: "second-host" } };
  expect(() => activeCodeHost([plugin, second])).toThrow("one code host, not fake-host and second");
});

test("another host delivers a verified suite without GitHub headers and can explicitly ignore it", async () => {
  const fake = createFakeCodeHost();
  const { context, connection, repository } = fake;
  const commit = "a".repeat(40);
  const deliveries: CodeHostDelivery[] = [];
  const confirmed: string[] = [];
  const checks: string[] = [];
  const plugin: CodeHostPlugin = {
    ...fake.plugin,
    async webhook(_, { headers, body }) {
      if (
        headers["x-example-signature"] !== "fixture" ||
        new TextDecoder().decode(body) !== "completed"
      )
        return { verified: false, reason: "bad_signature" };
      const deliveryId = headers["x-example-id"] ?? null;
      const base = {
        verified: true as const,
        connection: connection.id,
        deliveryId,
        events: [{ kind: "checks" as const, repository, commit }],
      };
      if (deliveryId === "ignored") return { ...base, ignored: true };
      return {
        ...base,
        delivery: {
          event: "build",
          repository,
          pullNumber: null,
          detail: {
            kind: "checks",
            source: "suite",
            commit,
            branches: ["main"],
            suiteId: 9,
            origin: "native",
            completed: true,
            failed: false,
          },
        },
      };
    },
  };
  const headers = { "x-example-id": "suite", "x-example-signature": "fixture" };
  const contract = await runCodeHostContract({
    ...fake,
    plugin,
    completedSuite: {
      request: { headers, body: new TextEncoder().encode("completed"), receivedAtMs: 1 },
      deliveryId: "suite",
      commit,
    },
  });
  expect(contract.filter((check) => !check.ok)).toEqual([]);
  const send = (id: string) =>
    handleCodeHostWebhook(
      new Request("https://paws.example/hooks", {
        method: "POST",
        headers: { ...headers, "x-example-id": id },
        body: "completed",
      }),
      {
        plugin,
        context,
        check: async () => true,
        inbox: {
          accept: async (delivery) => void deliveries.push(delivery),
          confirmed: async (account, deliveryId) => void confirmed.push(account + "/" + deliveryId),
          checks: async (account) => void checks.push(account),
        },
      },
      { enabled: true },
    );
  expect((await send("ignored")).status).toBe(200);
  expect((await send("suite")).status).toBe(200);
  expect(deliveries).toEqual([
    {
      deliveryId: "suite",
      connection: connection.id,
      event: "build",
      repository,
      pullNumber: null,
      detail: {
        kind: "checks",
        source: "suite",
        commit,
        branches: ["main"],
        suiteId: 9,
        origin: "native",
        completed: true,
        failed: false,
      },
    },
  ]);
  expect(confirmed).toEqual([connection.id + "/suite"]);
  expect(checks).toEqual([connection.id]);
});
