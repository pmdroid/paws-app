import { expect, test } from "bun:test";
import { fakeVmProvider } from "./fake-vm-provider";
import { checkCapabilities, vmContract } from "./vm-provider-contract";

vmContract("fake", (failure) => {
  const fixture = fakeVmProvider();
  if (failure) fixture.rejectNext(failure);
  return fixture;
});

test("fake rejects an unsupported declared capability", () => {
  const { plugin } = fakeVmProvider();
  const { wake, ...adapter } = plugin.adapter;
  expect(wake).toBeFunction();
  expect(() => checkCapabilities({ ...plugin, adapter })).toThrow("fake lacks wake()");
});

test.each(["working", "limited", "rejected", "unreachable"] as const)(
  "fake key check returns %s",
  async (state) => {
    const { check } = fakeVmProvider(state);
    expect(await check()).toMatchObject({ state, facts: [{ name: "key", text: state }] });
  },
);

test("fake reconciles a timed out create and notices disappearance", async () => {
  const {
    driver,
    plugin: { adapter },
    name,
  } = fakeVmProvider();
  const committed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  driver.aroundNext("create", async (run) => {
    run();
    committed.resolve();
    await release.promise;
    throw new Error("Create timed out");
  });
  const reply = adapter.create(name, {}, "operation");
  await committed.promise;
  expect(await adapter.status(name)).toBe("running");
  release.resolve();
  await expect(reply).rejects.toThrow("Create timed out");
  expect(await adapter.status(name)).toBe("running");
  expect(driver.calls.filter((call) => call.op === "create")).toHaveLength(1);
  driver.vms.delete(name);
  expect(await adapter.status(name)).toBe("missing");
});
