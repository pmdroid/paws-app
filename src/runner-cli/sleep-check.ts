import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { RUNNER_AGENT_ENV_ROOT, onTmpfs, runnerSignInsLeft } from "../runner-execution";

export function runnerSleepLeftovers(
  agentHome: string,
  issueVm = false,
  agentRuntime = RUNNER_AGENT_ENV_ROOT,
) {
  const accounts = join(agentHome, ".paws-accounts");
  const left = runnerSignInsLeft(agentHome);
  // Security: The handoff directory remains until the runner confirms the worker has stopped.
  if (
    issueVm &&
    existsSync(agentRuntime) &&
    readdirSync(agentRuntime).some((name) => name.endsWith(".secrets"))
  )
    left.push("run secret cleanup is pending");
  if (issueVm && !(existsSync(accounts) && onTmpfs(accounts)))
    left.push("account homes are not on a tmpfs");
  return left;
}
