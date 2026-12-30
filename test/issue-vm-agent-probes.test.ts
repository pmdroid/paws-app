import { afterEach, expect, test } from "bun:test";
import { probedVms } from "./issue-vm-probe-fixture";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function vms() {
  const opened = await probedVms();
  closers.push(opened.close);
  return opened;
}

test("a VM's agent gets no probe or sign-in check until the VM reports its install", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { listed: ["claude"] });
  await f.models.refresh();
  await f.health.refresh();
  expect(await f.health.afterSignIn(runnerId, "claude")).toBe(false);
  await f.beat(runnerId, "claude", "installing");
  await f.models.refresh();
  await f.health.refresh();
  expect(await f.names(runnerId)).toEqual([]);
  await f.beat(runnerId, "claude", "current");
  expect(await f.names(runnerId)).toEqual(["claude default"]);
  await f.answer(await f.next(runnerId));
  await f.health.refresh();
  expect(await f.open(runnerId)).toEqual(["claude login"]);
});

test("the same install reported again queues no second probe", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { listed: ["claude"] });
  await f.beat(runnerId, "claude", "current");
  await f.answer(await f.next(runnerId), { error: "No space left on device" });
  for (let beat = 0; beat < 3; beat++) {
    await f.later(10_000);
    await f.beat(runnerId, "claude", "current");
  }
  expect(await f.names(runnerId)).toEqual(["claude default"]);
});

test("an agent that is ready doesn't wait for the one that still installs", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { agents: ["claude", "codex"], listed: ["claude", "codex"] });
  await f.beat(runnerId, "codex", "current");
  expect(await f.names(runnerId)).toEqual(["codex default"]);
  await f.answer(await f.next(runnerId));
  expect(await f.open(runnerId)).toEqual([]);
});

test("a failed install gets no probe", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { listed: ["claude"] });
  await f.beat(runnerId, "claude", "failed");
  await f.models.refresh();
  expect(await f.names(runnerId)).toEqual([]);
});

test("an agent that isn't on the VM's list is probed at once", async () => {
  const f = await vms();
  const runnerId = await f.vm("one", { agents: ["claude", "codex"], listed: ["codex"] });
  await f.models.refresh();
  expect(await f.names(runnerId)).toEqual(["claude default"]);
});
