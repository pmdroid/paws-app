import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  constants,
  fchmodSync,
  fchownSync,
  fsyncSync,
  openSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { journalCaught } from "../journal";
import { ExecutionIdSchema } from "./jobs";
import type { RunnerSpool } from "./spool";

export const RUNNER_AGENT_USER_ENV = "PAWS_AGENT_USER";

export const RUNNER_AGENT_ENV_ROOT = "/run/paws-runner/agent";

export type RunnerSystemctl = (
  args: readonly string[],
  timeout?: number,
) => Promise<{ code: number; output: string }>;

export const runnerSystemctl: RunnerSystemctl = (args, timeout = 60_000) =>
  new Promise((resolve) => {
    execFile(
      "/usr/bin/systemctl",
      ["--no-ask-password", ...args],
      { env: { PATH: "/usr/bin:/bin", LANG: "C" }, timeout, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, output: `${stdout}${stderr}` });
      },
    );
  });

export function agentUnit(executionId: string): string {
  return `paws-agent@${ExecutionIdSchema.parse(executionId)}.service`;
}

export async function resetAgentUnit(systemctl: RunnerSystemctl, unit: string): Promise<void> {
  try {
    const { code, output } = await systemctl(["reset-failed", unit], 5_000);
    if (code !== 0) throw new Error(`Could not reset ${unit}: ${output.trim().slice(0, 200)}`);
  } catch (error) {
    journalCaught(error, "agent-unit.resetAgentUnit", null);
  }
}

export async function resetUnknownAgentUnits(
  spool: RunnerSpool,
  systemctl: RunnerSystemctl = runnerSystemctl,
): Promise<void> {
  try {
    const { code, output } = await systemctl(
      [
        "list-units",
        "--state=failed",
        "--no-legend",
        "--plain",
        "--no-pager",
        "paws-agent@*.service",
      ],
      5_000,
    );
    if (code !== 0)
      throw new Error(`Could not list failed agent units: ${output.trim().slice(0, 200)}`);
    for (const line of output.split("\n")) {
      const [unit, , state] = line.trim().split(/\s+/);
      const id = /^paws-agent@([^@]+)\.service$/.exec(unit ?? "")?.[1];
      if (
        state === "failed" &&
        id &&
        ExecutionIdSchema.safeParse(id).success &&
        !existsSync(join(spool.root, id))
      )
        await resetAgentUnit(systemctl, agentUnit(id));
    }
  } catch (error) {
    journalCaught(error, "agent-unit.resetUnknownAgentUnits", null);
  }
}

export function agentUnitFailure(executionId: string, verb: "start" | "stop", output: string) {
  const reason = output.trim().split("\n")[0]?.slice(0, 200) || "systemctl failed";
  return new Error(
    `Runner worker could not ${verb} ${agentUnit(executionId)}: ${reason}. agentUser is "paws-agent" in /etc/paws-runner/config.json; set it to "runner" to run agents as paws-runner.`,
  );
}

export function agentEnvPath(root: string, executionId: string): string {
  return join(root, `${ExecutionIdSchema.parse(executionId)}.env`);
}

export function writeAgentEnv(
  root: string,
  executionId: string,
  values: Record<string, string>,
  agentGid?: number,
): void {
  const lines = Object.entries(values).map(([key, value]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || !/^[A-Za-z0-9._/:=+@-]*$/.test(value))
      throw new Error("Runner worker environment is not safe for an environment file");
    return `${key}=${value}\n`;
  });
  const fd = openSync(
    agentEnvPath(root, executionId),
    constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o640,
  );
  try {
    if (agentGid !== undefined) fchownSync(fd, process.getuid?.() ?? -1, agentGid);
    fchmodSync(fd, 0o640);
    writeSync(fd, lines.join(""));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeAgentFile(path: string, site: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    journalCaught(error, site, null, "optional file may be absent");
  }
}

export function removeAgentEnv(root: string, executionId: string): void {
  removeAgentFile(agentEnvPath(root, executionId), "agent-unit.removeAgentEnv.unlinkSync");
}

export function removeAgentLog(root: string, executionId: string): void {
  removeAgentFile(
    join(root, `${ExecutionIdSchema.parse(executionId)}.log`),
    "agent-unit.removeAgentLog.unlinkSync",
  );
}
