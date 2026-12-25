import { expect, test } from "bun:test";
import { fakeVmProvider } from "./fake-vm-provider";
import { runVmProviderContract } from "../src/plugins";
import { vmContract } from "./vm-provider-contract";

vmContract("fake", (failure) => {
  const fixture = fakeVmProvider();
  if (failure) fixture.rejectNext(failure);
  return fixture;
});

test("fake rejects an unsupported declared capability", async () => {
  const { plugin, name } = fakeVmProvider();
  const { wake, ...adapter } = plugin.adapter;
  expect(wake).toBeFunction();
  const [first] = await runVmProviderContract(() => ({ plugin: { ...plugin, adapter }, name }));
  expect(first).toMatchObject({
    ok: false,
    detail: "fake lacks wake() for its declared capabilities",
  });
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
