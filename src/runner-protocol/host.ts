import { z } from "zod";
import { runnerReleaseAtLeast } from "./lease";
import type { RunnerVersion } from "./versions";

const bytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const load = z.number().nonnegative().max(1_000_000);
export const RunnerReleaseVersionSchema = z
  .string()
  .max(32)
  .regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/);
const releaseVersion = RunnerReleaseVersionSchema;
/** mise uses calendar versions such as `2026.10.18`. */
const miseVersion = z
  .string()
  .max(32)
  .regex(/^[0-9]{4}\.(0|[1-9][0-9]?)\.(0|[1-9][0-9]{0,3})$/);
const osField = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._~+-]+$/);

/** A process running as the runner user outside the runner's own process tree. */
export const RunnerStrayProcessSchema = z.strictObject({
  pid: z
    .number()
    .int()
    .min(2)
    .max(2 ** 31),
  /** The kernel's short process name, never the command line, which can hold secrets. */
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[\x20-\x7e]+$/),
  ageSeconds: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  /** Percent of one core, so a busy multithreaded process can pass 100. */
  cpuPercent: z.number().min(0).max(409_600),
});

export type RunnerStrayProcess = z.infer<typeof RunnerStrayProcessSchema>;

export const RUNNER_AGENT_USERS = ["runner", "paws-agent"] as const;
export type RunnerAgentUser = (typeof RUNNER_AGENT_USERS)[number];

/** Host sample a runner sends with its heartbeat. The runner leaves out each field it cannot read. */
export const RunnerHostStatusSchema = z.strictObject({
  cpuPercent: z.number().min(0).max(100).optional(),
  /** Online CPUs, so load can be read against the core count. */
  cpuCount: z.number().int().min(1).max(4096).optional(),
  memoryTotalBytes: bytes.optional(),
  memoryAvailableBytes: bytes.optional(),
  load1: load.optional(),
  load5: load.optional(),
  load15: load.optional(),
  diskTotalBytes: bytes.optional(),
  diskFreeBytes: bytes.optional(),
  osId: osField.optional(),
  osVersion: osField.optional(),
  runnerVersion: releaseVersion.optional(),
  /** Version of the mise binary shipped next to the runner. */
  miseVersion: miseVersion.optional(),
  strayProcesses: z.array(RunnerStrayProcessSchema).max(20).optional(),
  agentUser: z.enum(RUNNER_AGENT_USERS).optional(),
  healthFailure: z.string().min(1).max(500).nullable().optional(),
});

export type RunnerHostStatus = z.infer<typeof RunnerHostStatusSchema>;

export const RunnerFilesystemSchema = z.strictObject({
  mount: z
    .string()
    .min(1)
    .max(256)
    .regex(/^\/[\x20-\x7e]*$/),
  totalBytes: bytes,
  freeBytes: bytes,
  totalInodes: bytes,
  freeInodes: bytes,
});

export type RunnerFilesystem = z.infer<typeof RunnerFilesystemSchema>;

export const RunnerFilesystemsSchema = z.array(RunnerFilesystemSchema).max(8);

const GIB = 1024 ** 3;

export function filesystemAlmostFull(filesystem: RunnerFilesystem): string | null {
  const { mount, totalBytes, freeBytes, totalInodes, freeInodes } = filesystem;
  if (freeBytes < 2 * GIB || freeBytes < totalBytes * 0.05) {
    const free =
      freeBytes >= GIB
        ? `${(freeBytes / GIB).toFixed(1)} GB`
        : `${Math.round(freeBytes / 1024 ** 2)} MB`;
    return `${mount} almost full (${free} free)`;
  }
  if (totalInodes > 0 && freeInodes < totalInodes * 0.05)
    return `${mount} almost full (${freeInodes} inodes free)`;
  return null;
}

/** The version from `mise --version` output such as `2026.10.18 linux-x64 (2026-10-23)`. */
export function miseVersionFromOutput(output: string): string | null {
  const parsed = miseVersion.safeParse(output.trim().split(/\s+/, 1)[0]);
  return parsed.success ? parsed.data : null;
}

export function pendingUpgradeVersion(running: string, manifest: unknown): string | null {
  const parsed = releaseVersion.safeParse((manifest as { version?: unknown } | null)?.version);
  if (!parsed.success) return null;
  const packaged = parsed.data.split(".").map(Number) as unknown as RunnerVersion;
  return runnerReleaseAtLeast(running, packaged) ? null : parsed.data;
}

/** Release version from an installed path such as `/opt/paws-runner/releases/1.2.3/bin/bun`. */
export function releaseVersionFromPath(path: string): string | null {
  const match = /\/releases\/([^/]+)\//.exec(path.endsWith("/") ? path : `${path}/`);
  const parsed = releaseVersion.safeParse(match?.[1]);
  return parsed.success ? parsed.data : null;
}
