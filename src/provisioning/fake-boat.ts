import { assertCommand, assertVmName } from "./names";
import type { VmSnapshots } from "../plugins";
import {
  ProvisioningError,
  type BoatProvider,
  type RequestedVmSize,
  type ProvisioningOperation,
  type VmState,
} from "./types";

type BoatSnapshots = Omit<VmSnapshots, "isPlanRefusal">;
type BoatSnapshotState = Awaited<ReturnType<VmSnapshots["snapshotState"]>>;

export type FakeBoatSandbox = {
  id: string;
  name: string;
  from: string | null;
  size: RequestedVmSize | null;
  ttlSeconds: number | null;
  state: string;
};

export type FakeBoatCall = { operation: ProvisioningOperation; vm: string; command?: string };

export type FakeBoatOptions = {
  now?: () => number;
  startsPerMinute?: number;
  retryAfterSeconds?: number;
  zeroDataRetention?: boolean;
  lookup?: (name: string) => string | null;
  closeInbound?: (name: string) => void | Promise<void>;
  saveSnapshot?: (snapshot: string) => void;
};

export type FakeBoatSnapshot = { state: BoatSnapshotState; createdAt: number };

export type FakeBoat = BoatProvider &
  BoatSnapshots & {
    readonly snapshots: Map<string, FakeBoatSnapshot>;
    readonly calls: FakeBoatCall[];
    readonly sandboxes: Map<string, FakeBoatSandbox>;
    lookup(name: string): string | null;
    setState(name: string, state: string): void;
  };

const MINUTE = 60_000;

function vmState(state: string): VmState {
  if (state === "ready") return "running";
  if (state === "provisioning") return "starting";
  if (state === "archiving") return "stopping";
  if (state === "archived") return "stopped";
  return state === "error" ? "error" : "unknown";
}

export function createFakeBoat(options: FakeBoatOptions = {}): FakeBoat {
  const now = options.now ?? (() => Date.now());
  const calls: FakeBoatCall[] = [];
  const sandboxes = new Map<string, FakeBoatSandbox>();
  const keys = new Map<string, FakeBoatSandbox>();
  const bodies = new Map<string, string>();
  const snapshots = new Map<string, FakeBoatSnapshot>();
  const starts: number[] = [];
  let next = 0;

  function existing(operation: ProvisioningOperation, vm: string): FakeBoatSandbox {
    const id = options.lookup === undefined ? undefined : options.lookup(vm);
    const found = sandboxes.get(vm);
    if (id === null)
      throw new ProvisioningError(operation, "missing", `fake boat ${operation}: no id for ${vm}.`);
    if (found !== undefined && (id === undefined || found.id === id)) return found;
    throw new ProvisioningError(
      operation,
      "missing",
      `fake boat ${operation}: ${vm} is gone.`,
      404,
    );
  }

  function start(operation: ProvisioningOperation, vm: string): void {
    const limit = options.startsPerMinute;
    const at = now();
    while (starts.length > 0 && (starts[0] ?? 0) <= at - MINUTE) starts.shift();
    if (limit !== undefined && starts.length >= limit)
      throw new ProvisioningError(
        operation,
        "rate_limited",
        `fake boat ${operation} for ${vm} failed with HTTP 429 (rate_limited).`,
        429,
        "rate_limited: start limit reached",
        (options.retryAfterSeconds ?? 60) * 1000,
      );
    starts.push(at);
  }

  function conflict(operation: ProvisioningOperation, vm: string, code: string): never {
    throw new ProvisioningError(
      operation,
      "conflict",
      `fake boat ${operation} for ${vm} failed with HTTP 409 (conflict).`,
      409,
      code,
      1000,
    );
  }

  return {
    id: "boat",
    calls,
    sandboxes,
    snapshots,

    lookup(name) {
      return sandboxes.get(name)?.id ?? null;
    },

    setState(name, state) {
      existing("getVm", name).state = state;
    },

    async createVm(name, size, request) {
      calls.push({ operation: "createVm", vm: name });
      const vm = assertVmName("createVm", name);
      const again = request === undefined ? undefined : keys.get(request.key);
      const body = JSON.stringify([vm, size ?? null, request?.from ?? null]);
      if (again !== undefined) {
        if (bodies.get(request!.key) !== body) conflict("createVm", vm, "idempotency_key_reused");
        return { name: again.name, id: again.id };
      }
      if (request?.from?.startsWith("paws-runner-") && !snapshots.has(request.from))
        throw new ProvisioningError(
          "createVm",
          "missing",
          `fake boat createVm for ${vm} failed with HTTP 404 (missing).`,
          404,
          "snapshot_not_found: no such snapshot",
        );
      start("createVm", vm);
      next += 1;
      const sandbox: FakeBoatSandbox = {
        id: `bx_fake${String(next).padStart(4, "0")}`,
        name: vm,
        from: request?.from ?? null,
        size: size ?? null,
        ttlSeconds: request?.ttlSeconds ?? null,
        state: "provisioning",
      };
      sandboxes.set(vm, sandbox);
      if (request !== undefined) {
        keys.set(request.key, sandbox);
        bodies.set(request.key, body);
      }
      return { name: vm, id: sandbox.id };
    },

    async getVm(name) {
      calls.push({ operation: "getVm", vm: name });
      const vm = assertVmName("getVm", name);
      const sandbox = existing("getVm", vm);
      const seen = sandbox.state;
      if (seen === "provisioning") sandbox.state = "ready";
      if (seen === "archiving") sandbox.state = "archived";
      return { name: vm, status: seen, state: vmState(seen) };
    },

    async execVm(name, command) {
      calls.push({ operation: "execVm", vm: name, command });
      const vm = assertVmName("execVm", name);
      assertCommand(command);
      if (existing("execVm", vm).state !== "ready") conflict("execVm", vm, "machine_not_running");
      return { exitCode: 0, stdout: "", stderr: "" };
    },

    async stopVm(name) {
      calls.push({ operation: "stopVm", vm: name });
      const vm = assertVmName("stopVm", name);
      const sandbox = existing("stopVm", vm);
      if (sandbox.state !== "ready") conflict("stopVm", vm, "sandbox_not_ready");
      if (options.zeroDataRetention === true) sandboxes.delete(vm);
      else sandbox.state = "archiving";
    },

    async resumeVm(name) {
      calls.push({ operation: "resumeVm", vm: name });
      const vm = assertVmName("resumeVm", name);
      const sandbox = existing("resumeVm", vm);
      if (sandbox.state === "archiving") conflict("resumeVm", vm, "sandbox_stopping");
      if (sandbox.state !== "archived") return;
      start("resumeVm", vm);
      sandbox.state = "provisioning";
    },

    async closeInbound(name) {
      calls.push({ operation: "closeInbound", vm: name });
      const vm = assertVmName("closeInbound", name);
      existing("closeInbound", vm);
      await options.closeInbound?.(vm);
    },

    async saveSnapshot(name, snapshot) {
      calls.push({ operation: "saveSnapshot", vm: name });
      existing("saveSnapshot", assertVmName("saveSnapshot", name));
      options.saveSnapshot?.(snapshot);
      snapshots.set(snapshot, { state: "saving", createdAt: now() });
    },

    async snapshotState(snapshot) {
      const saved = snapshots.get(snapshot);
      if (saved === undefined) return "missing";
      const seen = saved.state;
      if (seen === "saving") saved.state = "ready";
      return seen;
    },

    async listSnapshots(prefix) {
      return [...snapshots]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, { createdAt }]) => ({ name, createdAt }));
    },

    async deleteSnapshot(snapshot) {
      calls.push({ operation: "deleteSnapshot", vm: snapshot });
      snapshots.delete(snapshot);
    },

    async deleteVm(name) {
      calls.push({ operation: "deleteVm", vm: name });
      const vm = assertVmName("deleteVm", name);
      return sandboxes.delete(vm) ? "deleted" : "missing";
    },
  };
}
