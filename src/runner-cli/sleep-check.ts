import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { heldCredentialsLeft } from "../runner-daemon";
import { RUNNER_AGENT_ENV_ROOT, onTmpfs, runnerSignInsLeft } from "../runner-execution";

export const ISSUE_VM_CREDENTIALS = "/run/paws-runner/credentials";

export function runnerSleepLeftovers(
  agentHome: string,
  credentials: string,
  issueVm = false,
  agentRuntime = RUNNER_AGENT_ENV_ROOT,
) {
  const accounts = join(agentHome, ".paws-accounts");
  const left = runnerSignInsLeft(agentHome);
  const held = heldCredentialsLeft(credentials);
  // Security: The handoff directory remains until the runner confirms the worker has stopped.
  if (
    issueVm &&
    existsSync(agentRuntime) &&
    readdirSync(agentRuntime).some((name) => name.endsWith(".secrets"))
  )
    left.push("run secret cleanup is pending");
  if (held) left.push(`${held} held or pending sign-in uploads`);
  if (issueVm && held === null) left.push("runner credential store is not ready");
  if (issueVm && !(existsSync(accounts) && onTmpfs(accounts)))
    left.push("account homes are not on a tmpfs");
  return left;
}
