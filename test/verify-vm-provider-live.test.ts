import { expect, test } from "bun:test";
import { liveOptions, verifyLifecycle } from "../scripts/verify-vm-provider-live";

const name = "paws-smoke-abcdefabcdefabcdefabcdefabcdefab";
const confirmation = "create-one-disposable-vm";
type Context = Parameters<typeof verifyLifecycle>[0];

function fixture() {
  const events: string[] = [];
  let status: Awaited<ReturnType<Context["port"]["status"]>> = "missing";
  const abort = new AbortController();
  const port: Context["port"] = {
    async poolReady() {
      return true;
    },
    async status(vm) {
      events.push(`status:${vm}`);
      return status;
    },
    async listed(vm) {
      events.push(`list:${vm}`);
      return status !== "missing";
    },
    async create(vm) {
      events.push(`create:${vm}`);
      status = "running";
    },
    async exec(vm) {
      events.push(`exec:${vm}`);
      return true;
    },
    async sleep(vm) {
      events.push(`sleep:${vm}`);
      status = "paused";
    },
    async wake(vm) {
      events.push(`wake:${vm}`);
      status = "running";
    },
    async delete(vm) {
      events.push(`delete:${vm}`);
      status = "missing";
    },
  };
  const phases: string[] = [];
  const options: Context = {
    name,
    port,
    signal: abort.signal,
    wait: async () => {},
    phase: (p) => phases.push(p),
    foreignName: () => false,
  };
  return {
    options,
    port,
    abort,
    events,
    phases,
    set: (s: typeof status) => {
      status = s;
    },
  };
}

test("requires explicit opt-in, a dedicated pool, and the dedicated token", () => {
  expect(liveOptions([], {})).toBeNull();
  const args = ["--live", "--pool", "paws-smoke-test"];
  expect(() => liveOptions(args, { PAWS_VM_SMOKE_EXE_DEV_TOKEN: "test" })).toThrow("opt in");
  const env = { PAWS_VM_SMOKE_CONFIRM: confirmation, PAWS_VM_SMOKE_EXE_DEV_TOKEN: "test" };
  expect(() => liveOptions(["--live", "--pool", "production"], env)).toThrow("dedicated");
  expect(() => liveOptions(args, { PAWS_VM_SMOKE_CONFIRM: confirmation })).toThrow("TOKEN");
  expect(liveOptions(args, env)).toEqual({ pool: "paws-smoke-test", token: "test" });
});

test("runs one exact VM, probes after boot and wake, and verifies deletion twice", async () => {
  const { options, events, phases } = fixture();
  expect(await verifyLifecycle(options)).toEqual({ failed: null, cleanupVerified: true });
  expect(phases).toEqual(["preflight", "create", "ready", "exec", "sleep", "wake", "delete"]);
  expect(events.filter((e) => /^(create|delete|exec):/.test(e))).toEqual([
    `create:${name}`,
    `exec:${name}`,
    `exec:${name}`,
    `delete:${name}`,
  ]);
  expect(events.slice(-4)).toEqual([
    `status:${name}`,
    `list:${name}`,
    `status:${name}`,
    `list:${name}`,
  ]);
});

test("refuses a colliding name without create or delete", async () => {
  const { options, events, set } = fixture();
  set("running");
  expect(await verifyLifecycle(options)).toEqual({ failed: "preflight", cleanupVerified: true });
  expect(events).toEqual([`status:${name}`]);
});

test("does not retry lost create, but reconciles a late instance and verifies deletion", async () => {
  const { options, port, events, set } = fixture();
  port.create = async (vm) => {
    events.push(`create:${vm}`);
    throw new Error("response lost");
  };
  options.wait = async () => {
    if (!events.some((e) => e.startsWith("delete:"))) set("running");
  };
  expect(await verifyLifecycle(options)).toEqual({ failed: "create", cleanupVerified: true });
  expect(events.filter((e) => /^(create|delete):/.test(e))).toEqual([
    `create:${name}`,
    `delete:${name}`,
  ]);
});

test("does not delete an explicit foreign-name refusal or treat an uncertain create as clean", async () => {
  const { options, port, events } = fixture();
  port.create = async () => {
    throw new Error("ambiguous create");
  };
  expect(await verifyLifecycle(options)).toEqual({ failed: "create", cleanupVerified: false });
  options.foreignName = () => true;
  expect(await verifyLifecycle(options)).toEqual({ failed: "create", cleanupVerified: true });
  expect(events.some((e) => e.startsWith("delete:"))).toBe(false);
});

test("interruptions still clean up, and a delete acknowledgement alone does not pass", async () => {
  const { options, port, abort } = fixture();
  port.exec = async () => {
    abort.abort();
    return true;
  };
  port.delete = async () => {};
  expect(await verifyLifecycle(options)).toEqual({ failed: "sleep", cleanupVerified: false });
});

test("a lost delete response can pass only on provider readback", async () => {
  const { options, port, set } = fixture();
  port.delete = async () => {
    set("missing");
    throw new Error("lost delete response");
  };
  expect(await verifyLifecycle(options)).toEqual({ failed: null, cleanupVerified: true });
});
