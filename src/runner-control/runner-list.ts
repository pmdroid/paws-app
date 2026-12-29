import { z } from "zod";

const text = z.string();
const number = z.number();
const nullableNumber = number.nullable();
const nullableText = text.nullable();
const capacity = z.object({ used: number, total: number });
export const runnerState = z.enum(["active", "paused", "draining", "revoked"]);
const report = { version: text, error: nullableText, reportedAt: number };
const runner = z.object({
  id: text,
  workspaceId: text,
  ownerUserId: text,
  ownerName: nullableText,
  name: text,
  status: runnerState,
  isolation: text,
  fence: number,
  hasRunWork: z.boolean(),
  hostWarnings: z.array(text).optional(),
  metrics: z
    .object({
      cpuPercent: nullableNumber,
      cpuCount: nullableNumber,
      memoryTotalBytes: nullableNumber,
      memoryAvailableBytes: nullableNumber,
      load1: nullableNumber,
      load5: nullableNumber,
      load15: nullableNumber,
      diskTotalBytes: nullableNumber,
      diskFreeBytes: nullableNumber,
      strayProcesses: z
        .array(z.object({ pid: number, name: text, ageSeconds: number, cpuPercent: number }))
        .nullable(),
      reportedAt: number,
    })
    .nullable(),
  os: z.object({ id: nullableText, version: nullableText }).nullable(),
  version: nullableText,
  unhealthy: nullableText,
  idle: z.boolean(),
  helpersUndelivered: z.boolean(),
  slots: capacity,
  conversations: capacity.nullable(),
  concurrency: z
    .object({ desired: nullableNumber, applied: number, ceiling: nullableNumber })
    .nullable(),
  running: z.array(
    z.object({
      runId: text,
      identifier: text,
      title: text,
      phase: z.enum(["working", "closeout", "fixing", "merging"]),
      startedAt: number,
      movable: z.boolean(),
    }),
  ),
  skills: z.array(
    z.object({
      name: text,
      version: text,
      installedVersion: nullableText,
      state: z.enum(["up_to_date", "installing", "out_of_date", "failed"]),
      error: nullableText,
      waiting: nullableNumber,
      reportedAt: nullableNumber,
    }),
  ),
  runtimes: z.array(z.object({ ...report, tool: text, status: z.enum(["installed", "failed"]) })),
  codingAgents: z.array(
    z.object({
      ...report,
      agent: text,
      name: text,
      status: z.enum(["current", "installing", "failed"]),
    }),
  ),
  repositories: z.object({ admin: z.array(text).nullable(), host: z.array(text).nullable() }),
});

const list = z.object({
  runners: z.array(runner),
  serverVersion: nullableText,
  latestRunnerVersion: nullableText,
});
const setup = z.object({
  runners: z.array(z.never()).max(0),
  setupRequired: z.literal(true),
  workspaceReady: z.boolean(),
});
export const runnerList = z.union([list, setup]);
