import { expect, test } from "bun:test";
import { vmCapabilityProblem } from "../src/plugins";
import { fakeVmProvider } from "./fake-vm-provider";
import { vmContract } from "./vm-provider-contract";

vmContract("fake", (failure) => {
  const fixture = fakeVmProvider();
  if (failure) fixture.rejectNext(failure);
  return fixture;
});

test("a declared sleep capability also requires wake", () => {
  const { plugin } = fakeVmProvider();
  const adapter = { ...plugin.adapter, wake: undefined };
  expect(vmCapabilityProblem({ ...plugin, adapter })).toBe(
    "fake lacks wake() for its declared capabilities",
  );
});

test.each([
  ["working", "ok"],
  ["limited", "warn"],
  ["rejected", "error"],
  ["unreachable", "error"],
] as const)("a %s provider key reports the right severity", async (state, level) => {
  expect(await fakeVmProvider(state).check()).toMatchObject({
    state,
    facts: [{ name: "key", level }],
  });
});

test("a lost create reply can be reconciled without a second allocation", async () => {
  const {
    driver,
    plugin: { adapter },
    name,
  } = fakeVmProvider();
  driver.aroundNext("create", async (apply) => {
    apply();
    throw new Error("lost response");
  });
  await expect(adapter.create(name, {}, "create-once")).rejects.toThrow("lost response");
  expect(await adapter.status(name)).toBe("running");
  driver.vms.delete(name);
  expect(await adapter.status(name)).toBe("missing");
  expect(await adapter.delete(name)).toBe("missing");
  expect(driver.calls.filter(({ op }) => op === "create")).toHaveLength(1);
});
