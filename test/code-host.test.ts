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
    parts.filter((part) => part !== "setLabels"),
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
