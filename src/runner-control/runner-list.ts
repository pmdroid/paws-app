import { z } from "zod";
import { RUNNER_STATUSES } from "../core";
import { RUNNER_AGENT_STATUSES, RUNNER_RUNTIME_STATUSES } from "../runner-protocol";

const text = z.string();
const number = z.number();
const maybeNum = number.nullable();
const maybeText = text.nullable();
const capacity = z.object({ used: number, total: number });
export const runnerState = z.enum(RUNNER_STATUSES);
const report = { version: text, error: maybeText, reportedAt: number };
const stray = z.object({ pid: number, name: text, ageSeconds: number, cpuPercent: number });
const agentStatus = z.enum(RUNNER_AGENT_STATUSES);
const runner = z.object({
  id: text,
  workspaceId: text,
  ownerUserId: text,
  ownerName: maybeText,
  name: text,
  status: runnerState,
  isolation: text,
  fence: number,
  hasRunWork: z.boolean(),
  hostWarnings: z.array(text).optional(),
  metrics: z
    .object({
      cpuPercent: maybeNum,
      cpuCount: maybeNum,
      memoryTotalBytes: maybeNum,
      memoryAvailableBytes: maybeNum,
      load1: maybeNum,
      load5: maybeNum,
      load15: maybeNum,
      diskTotalBytes: maybeNum,
      diskFreeBytes: maybeNum,
      strayProcesses: z.array(stray).nullable(),
      reportedAt: number,
    })
    .nullable(),
  os: z.object({ id: maybeText, version: maybeText }).nullable(),
  version: maybeText,
  unhealthy: maybeText,
  idle: z.boolean(),
  helpersUndelivered: z.boolean(),
  slots: capacity,
  conversations: capacity.nullable(),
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
  runtimes: z.array(z.object({ ...report, tool: text, status: z.enum(RUNNER_RUNTIME_STATUSES) })),
  codingAgents: z.array(z.object({ ...report, agent: text, name: text, status: agentStatus })),
});

const versions = { serverVersion: maybeText, latestRunnerVersion: maybeText };
const list = z.object({ runners: z.array(runner), ...versions });
const runners = z.array(z.never()).max(0);
const setup = z.object({ runners, setupRequired: z.literal(true), workspaceReady: z.boolean() });
export const runnerList = z.union([list, setup]);
