import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { createExeDevVmPlugin } from "../src/plugins/builtins/exe-dev";
import { createExeDev } from "../src/provisioning/client";
import { isExeDevPoolName } from "../src/provisioning/names";
import { ProvisioningError } from "../src/provisioning/types";
import type { ProviderVmState } from "../src/plugins/api";

const CONSENT = "create-one-disposable-vm";
const POOL_PREFIX = "paws-smoke-";
const NAME_PATTERN = /^paws-smoke-[0-9a-f]{32}$/;
const PROBE = "paws-provider-smoke-ok";
const SIZE = { cpu: 1, memoryGb: 2, diskGb: 25 } as const;

export function liveOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({
    args,
    options: { live: { type: "boolean" }, pool: { type: "string" } },
    strict: true,
  });
  if (!values.live) return null;
  if (env.PAWS_VM_SMOKE_CONFIRM !== CONSENT)
    throw new Error("Set PAWS_VM_SMOKE_CONFIRM=create-one-disposable-vm to opt in.");
  if (!isExeDevPoolName(values.pool) || !values.pool.startsWith(POOL_PREFIX))
    throw new Error("Provide a dedicated --pool whose name starts with paws-smoke-.");
  const token = env.PAWS_VM_SMOKE_EXE_DEV_TOKEN;
  if (!token?.trim()) throw new Error("Set the dedicated PAWS_VM_SMOKE_EXE_DEV_TOKEN.");
  return { pool: values.pool, token };
}

type Phase = "preflight" | "create" | "ready" | "exec" | "sleep" | "wake" | "delete";
type Port = {
  poolReady(): Promise<boolean>;
  listed(name: string): Promise<boolean>;
  status(name: string): Promise<ProviderVmState>;
  create(name: string): Promise<void>;
  exec(name: string): Promise<boolean>;
  sleep(name: string): Promise<void>;
  wake(name: string): Promise<void>;
  delete(name: string): Promise<void>;
};

export async function verifyLifecycle({
  name,
  port,
  signal,
  wait,
  phase,
  foreignName,
}: {
  name: string;
  port: Port;
  signal: AbortSignal;
  wait(): Promise<void>;
  phase(value: Phase): void;
  foreignName(error: unknown): boolean;
}): Promise<{ failed: Phase | null; cleanupVerified: boolean }> {
  if (!NAME_PATTERN.test(name)) throw new Error("Invalid generated canary name.");
  let createSent = false;
  let createConfirmed = false;
  let refusedName = false;
  let failed: Phase | null = null;
  let stage: Phase = "preflight";

  function move(next: Phase) {
    stage = next;
    phase(next);
    signal.throwIfAborted();
  }

  async function until(predicate: () => Promise<boolean>, limit = 20) {
    for (let i = 0; i < limit; i++) {
      signal.throwIfAborted();
      if (await predicate()) return;
      if (i + 1 < limit) await wait();
    }
    throw new Error("State transition timed out.");
  }

  // The two reads use different provider commands: targeted status and team inventory.
  async function absent() {
    return (await port.status(name)) === "missing" && !(await port.listed(name));
  }

  async function cleanup() {
    if (!createSent || refusedName) return true;
    phase("delete");
    try {
      if (!createConfirmed) {
        // No second create. A timed-out create can arrive late, so use the same exact name.
        let appeared = false;
        for (let i = 0; i < 25; i++) {
          if ((await port.status(name)) !== "missing" && (await port.listed(name))) {
            appeared = true;
            break;
          }
          if (i + 1 < 25) await wait();
        }
        if (!appeared) return false;
      }

      // A delete response alone is not evidence of deletion. Even if it was lost, verify
      // both provider reads; a second observation also avoids a transient empty listing.
      await port.delete(name).catch(() => "response-lost");
      let absentReads = 0;
      for (let i = 0; i < 20; i++) {
        absentReads = (await absent()) ? absentReads + 1 : 0;
        if (absentReads >= 2) return true;
        if (i + 1 < 20) await wait();
      }
    } catch {
      // An unavailable read is never treated as proof of deletion.
    }
    return false;
  }

  let cleanupVerified = false;
  try {
    move("preflight");
    if (!(await port.poolReady()) || !(await absent())) throw new Error("Preflight refused.");

    move("create");
    createSent = true;
    try {
      await port.create(name);
      createConfirmed = true;
    } catch (error) {
      refusedName = foreignName(error);
      throw error;
    }

    move("ready");
    await until(async () => (await port.status(name)) === "running");

    move("exec");
    if (!(await port.exec(name))) throw new Error("Probe command failed.");

    move("sleep");
    await port.sleep(name);
    await until(async () => ["paused", "stopped"].includes(await port.status(name)));

    move("wake");
    await port.wake(name);
    await until(async () => (await port.status(name)) === "running");
    if (!(await port.exec(name))) throw new Error("Probe command failed after wake.");
    signal.throwIfAborted();
  } catch {
    // Do not log provider errors: they can contain account names or response bodies.
    failed = stage;
  } finally {
    cleanupVerified = await cleanup();
  }

  return { failed, cleanupVerified };
}

async function main() {
  let options: ReturnType<typeof liveOptions>;
  try {
    options = liveOptions(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(
      error instanceof Error && error.message.startsWith("Set ")
        ? error.message
        : "Expected --live --pool paws-smoke-<dedicated-test-pool> and explicit consent.",
    );
    process.exitCode = 2;
    return;
  }
  if (!options) {
    console.log("Dry run: exe.dev only; one VM (1 vCPU, 2 GB, 25 GB), no standalone mode.");
    console.log(
      "No credentials read and no provider calls. Live runs require explicit consent and --pool.",
    );
    return;
  }
  const { token, pool } = options;
  const name = `paws-smoke-${randomUUID().replaceAll("-", "")}`;
  const client = createExeDev({
    readToken: () => token,
    timeoutMs: {
      createVm: 90_000,
      getVm: 5_000,
      listVms: 5_000,
      deleteVm: 20_000,
      pauseVm: 30_000,
      resumeVm: 30_000,
      execVm: 12_000,
    },
  });
  const missing = (error: unknown) =>
    error instanceof ProvisioningError && error.code === "missing";
  const { adapter } = createExeDevVmPlugin(
    {
      ...client,
      // Explicitly pin the approved pool. The provider, not this script, enforces spend.
      createVm: (vm, size, request) => client.createVm(vm, { ...size, pool }, request),
    },
    missing,
  );
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(300_000)]);
  const stop = () => abort.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    console.log(`exe.dev lifecycle smoke: ${name}; record this name for emergency cleanup.`);
    let previous: Phase | null = null;
    let enteredAt = performance.now();
    function reportElapsed() {
      if (previous !== null) {
        console.log(`    ${previous}: ${Math.round(performance.now() - enteredAt)} ms`);
      }
    }
    const result = await verifyLifecycle({
      name,
      signal,
      wait: async () => {
        await Bun.sleep(5_000);
      },
      phase: (value) => {
        reportElapsed();
        previous = value;
        enteredAt = performance.now();
        console.log(`  ${value}`);
      },
      foreignName: (error) =>
        error instanceof ProvisioningError &&
        (error.code === "name_unavailable" || error.code === "conflict"),
      port: {
        poolReady: async () =>
          (await client.listPools()).some(
            (entry) =>
              entry.name === pool &&
              (entry.status === null || entry.status.toLowerCase() === "active"),
          ),
        listed: async (vm) => (await client.listVms()).some((entry) => entry.name === vm),
        status: adapter.status,
        create: async (vm) => {
          await adapter.create(vm, SIZE, vm);
        },
        exec: async (vm) => {
          const output = await adapter.exec(vm, `printf '%s' '${PROBE}'`, { timeoutMs: 10_000 });
          return output.exitCode === 0 && output.stdout === PROBE;
        },
        sleep: adapter.sleep,
        wake: adapter.wake,
        delete: async (vm) => {
          await adapter.delete(vm);
        },
      },
    });
    reportElapsed();
    if (!result.cleanupVerified) {
      console.error(
        `Cleanup NOT verified. Inspect the dedicated pool for exact name ${name} and remove it if present; recheck for a late create.`,
      );
    }
    if (result.failed) console.error(`Provider lifecycle failed during ${result.failed}.`);
    if (result.failed || !result.cleanupVerified) process.exitCode = 1;
    else
      console.log(
        "PASS: provider lifecycle and deletion confirmed. Paws runner enrollment was not tested.",
      );
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (import.meta.main) await main();
