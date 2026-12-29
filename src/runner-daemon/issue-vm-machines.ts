import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { journal, journalCaught } from "../journal";
import type { IssueVmDisks } from "./issue-vm-disks";

const UNIT = /^paws-issue-vm@([0-7][0-9A-HJKMNP-TV-Z]{25})-([0-9]+)-([0-9]+)-([0-9]+)\.service$/;
const ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const MAX_SLOT = 254;
const LIVE = new Set(["active", "activating", "deactivating", "reloading", "refreshing"]);
const KEPT_STATES = new Set(["creating", "awake", "asleep", "unknown"]);
const ISSUE_VM_STATE = "/var/lib/paws-issue-vm-state";
const PACKAGE_FAILURE = "PAWS_APT_FAILURE ";
const MAX_FAILURE_LINE = 300;
const SERIAL_TAIL_BYTES = 65_536;

export const ISSUE_VM_DISKS_QUERY = "disks=1&resources=1";

export type IssueVmUnits = {
  active(): Promise<string[]>;
  start(unit: string): Promise<void>;
  stop(unit: string): Promise<void>;
  serialTail(unit: string): Promise<string>;
};

export type IssueVmMachineSize = { vcpus: number; memoryGb: number };

export type IssueVmMachine = IssueVmMachineSize & { id: string; slot: number; unit: string };

export type IssueVmStopReason = "unknown" | "deleting" | "asleep" | "duplicate" | "over_limit";

export type IssueVmReconcile = {
  kept: IssueVmMachine[];
  stopped: { machine: IssueVmMachine; reason: IssueVmStopReason }[];
  started: IssueVmMachine[];
  waiting: string[];
  packageFailures: { machine: IssueVmMachine; reason: string }[];
  disksRemoved: string[];
  disks?: string[];
};

export type IssueVmPackageFailure = { id: string; reason: string };

export function issueVmUnit(id: string, slot: number, size: IssueVmMachineSize): string {
  return `paws-issue-vm@${id}-${slot}-${size.vcpus}-${size.memoryGb}.service`;
}

function startable(row: IssueVmHostRow): boolean {
  return (
    row.state === "creating" || (row.want === "awake" && ["awake", "asleep"].includes(row.state))
  );
}

export function runningIssueVmIds(units: string[]): string[] {
  return [...new Set(units.flatMap((unit) => machine(unit)?.id ?? []))].sort();
}

function machine(unit: string): IssueVmMachine | null {
  const match = UNIT.exec(unit);
  if (!match) return null;
  return {
    id: match[1]!,
    slot: Number(match[2]),
    vcpus: Number(match[3]),
    memoryGb: Number(match[4]),
    unit,
  };
}

export async function reconcileIssueVms(
  units: IssueVmUnits,
  host: IssueVmHostView,
  stage?: (row: { id: string; token: string; packages?: string[]; agentsSha256?: string }) => void,
  disks?: Pick<IssueVmDisks, "clone" | "list" | "remove"> | null,
): Promise<IssueVmReconcile> {
  const known = host.vmHost ? host.vms : [];
  const rows = new Map(known.map((row) => [row.id, row]));
  const result: IssueVmReconcile = {
    kept: [],
    stopped: [],
    started: [],
    waiting: [],
    packageFailures: [],
    disksRemoved: [],
  };
  const ids = new Set<string>();
  const used = new Set<number>();
  const limit = host.vmHost ? Math.min(host.slots, MAX_SLOT) : 0;
  const running = (await units.active())
    .map(machine)
    .filter((found): found is IssueVmMachine => found !== null)
    .sort((a, b) => a.slot - b.slot || a.unit.localeCompare(b.unit));
  for (const found of running) {
    const row = rows.get(found.id);
    const reason: IssueVmStopReason | null =
      row === undefined
        ? "unknown"
        : !KEPT_STATES.has(row.state)
          ? "deleting"
          : row.want === "asleep" && row.state !== "creating"
            ? "asleep"
            : ids.has(found.id) || used.has(found.slot)
              ? "duplicate"
              : ids.size >= limit
                ? "over_limit"
                : null;
    if (reason === null) {
      ids.add(found.id);
      used.add(found.slot);
      result.kept.push(found);
      if (row?.state === "creating" && row.packages?.length) {
        const failure = await packageFailure(units, found);
        if (failure !== null) result.packageFailures.push({ machine: found, reason: failure });
      }
      continue;
    }
    await units.stop(found.unit);
    journal(`issue_vm_stopped vm=${found.id} slot=${found.slot} reason=${reason}`);
    result.stopped.push({ machine: found, reason });
  }
  const diskGb = disks && host.vmHost ? host.size.diskGb : undefined;
  if (disks && (!host.vmHost || diskGb !== undefined)) {
    try {
      const listed = (await disks.list()).map((disk) => disk.id);
      const gone = listed.filter(
        (id) => !ids.has(id) && !KEPT_STATES.has(rows.get(id)?.state ?? "gone"),
      );
      if (gone.length > 0) result.disksRemoved = await disks.remove(gone);
      for (const id of result.disksRemoved) journal(`issue_vm_disk_deleted vm=${id}`);
      result.disks = listed.filter((id) => !result.disksRemoved.includes(id));
    } catch (error) {
      journalCaught(error, "runner-daemon.reconcileIssueVms.remove", null);
    }
  }
  if (!host.vmHost) return result;
  for (const row of known) {
    if (!startable(row) || ids.has(row.id)) continue;
    if (row.hold === true) {
      journal(`issue_vm_waiting vm=${row.id} reason=enrollment`);
      result.waiting.push(row.id);
      continue;
    }
    if (ids.size >= limit) {
      journal(`issue_vm_waiting vm=${row.id} slots=${limit}`);
      result.waiting.push(row.id);
      continue;
    }
    let slot = 1;
    while (used.has(slot)) slot += 1;
    const { vcpus, memoryGb } = row.size ?? host.size;
    const size = { vcpus, memoryGb };
    const vmDiskGb = row.size?.diskGb ?? diskGb;
    const started = { id: row.id, slot, ...size, unit: issueVmUnit(row.id, slot, size) };
    try {
      if (disks && vmDiskGb !== undefined && row.state === "creating") {
        const disk = await disks.clone(row.id, { diskGb: vmDiskGb, memoryGb });
        if (!disk.ok) {
          journal(
            `issue_vm_waiting vm=${row.id} reason=${disk.reason} need=${disk.needBytes} free=${disk.freeBytes}`,
          );
          result.waiting.push(row.id);
          continue;
        }
        if (result.disks && !result.disks.includes(row.id)) result.disks.push(row.id);
      }
      if (row.token !== undefined) stage?.({ ...row, token: row.token });
      await units.start(started.unit);
    } catch (error) {
      journalCaught(error, "runner-daemon.reconcileIssueVms.start", null);
      continue;
    }
    journal(`issue_vm_started vm=${row.id} slot=${slot}`);
    ids.add(row.id);
    used.add(slot);
    result.started.push(started);
  }
  return result;
}

async function packageFailure(units: IssueVmUnits, found: IssueVmMachine): Promise<string | null> {
  let tail: string;
  try {
    tail = await units.serialTail(found.unit);
  } catch (error) {
    journalCaught(error, "runner-daemon.reconcileIssueVms.serialTail", null);
    return null;
  }
  // Security: The guest writes its serial log, so only the last marked line goes on, cut and without control characters.
  const at = tail.lastIndexOf(PACKAGE_FAILURE);
  if (at === -1) return null;
  const line = tail.slice(at).split("\n", 1)[0]!.slice(0, MAX_FAILURE_LINE);
  return (
    line
      .slice(PACKAGE_FAILURE.length)
      .replace(/\p{Cc}/gu, " ")
      .trim() || "the package install failed"
  );
}

function readTail(path: string, bytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error(`${path} is not a file`);
    const length = Math.min(bytes, info.size);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const got = readSync(fd, buffer, read, length - read, info.size - length + read);
      if (got === 0) break;
      read += got;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function systemdIssueVmUnits(
  spawn: typeof Bun.spawn = Bun.spawn,
  state = ISSUE_VM_STATE,
): IssueVmUnits {
  const systemctl = async (args: string[]): Promise<string> => {
    const child = spawn(["/usr/bin/systemctl", ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout as ReadableStream).text(),
      new Response(child.stderr as ReadableStream).text(),
    ]);
    if (code !== 0) throw new Error(`systemctl ${args.join(" ")} failed: ${stderr.trim() || code}`);
    return stdout;
  };
  return {
    async active() {
      const listing = await systemctl([
        "list-units",
        "--all",
        "--plain",
        "--no-legend",
        "--no-pager",
        "--type=service",
        "paws-issue-vm@*",
      ]);
      return listing
        .split("\n")
        .map((line) => line.trim().split(/\s+/))
        .filter(([unit, , active]) => unit !== undefined && LIVE.has(active ?? ""))
        .map(([unit]) => unit!);
    },
    async start(unit) {
      await systemctl(["start", "--no-ask-password", unit]);
    },
    async stop(unit) {
      await systemctl(["stop", "--no-ask-password", unit]);
    },
    async serialTail(unit) {
      const found = machine(unit);
      if (found === null) throw new Error(`${unit} is not an issue VM unit`);
      await Promise.resolve();
      return readTail(join(state, found.id, "serial.log"), SERIAL_TAIL_BYTES);
    },
  };
}

export function createFakeIssueVmUnits() {
  const active = new Set<string>();
  const serial = new Map<string, string>();
  const calls: string[] = [];
  const units: IssueVmUnits = {
    async active() {
      await Promise.resolve();
      return [...active];
    },
    async start(unit) {
      calls.push(`start ${unit}`);
      await Promise.resolve();
      active.add(unit);
    },
    async stop(unit) {
      calls.push(`stop ${unit}`);
      await Promise.resolve();
      active.delete(unit);
    },
    async serialTail(unit) {
      calls.push(`serial ${unit}`);
      await Promise.resolve();
      return serial.get(unit) ?? "";
    },
  };
  return { units, active, serial, calls };
}

const VmId = z.string().regex(ID);

export const IssueVmHostViewSchema = z.discriminatedUnion("vmHost", [
  z.strictObject({ vmHost: z.literal(false) }),
  z.strictObject({
    vmHost: z.literal(true),
    slots: z.number().int().min(0),
    size: z.strictObject({
      vcpus: z.number().int().min(1),
      memoryGb: z.number().int().min(1),
      diskGb: z.number().int().min(10).max(500).optional(),
    }),
    vms: z.array(
      z.strictObject({
        id: VmId,
        state: z.string(),
        want: z.enum(["awake", "asleep"]).optional(),
        token: z
          .string()
          .regex(/^[A-Za-z0-9_-]{16,256}$/)
          .optional(),
        hold: z.literal(true).optional(),
        size: z
          .strictObject({
            vcpus: z.number().int().min(1).max(32),
            memoryGb: z.number().int().min(1).max(128),
            diskGb: z.number().int().min(10).max(500),
          })
          .optional(),
        packages: z
          .array(z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,99}$/))
          .max(100)
          .optional(),
        agentsSha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      }),
    ),
  }),
]);

export type IssueVmHostView = z.infer<typeof IssueVmHostViewSchema>;

type IssueVmHostRow = Extract<IssueVmHostView, { vmHost: true }>["vms"][number];
