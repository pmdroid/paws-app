export class AgentExitUnconfirmed extends Error {
  constructor() {
    super("Agent command exit could not be confirmed");
  }
}

// Security: An answer on stdout does not mean the CLI has finished rotating its sign-in.
export async function finishAgentCommand(
  child: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "kill" | "exited">,
) {
  const grace = Promise.withResolvers<null>();
  const force = setTimeout(() => grace.resolve(null), 1000);
  try {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    if ((await Promise.race([child.exited, grace.promise])) === null) {
      child.kill("SIGKILL");
      await child.exited;
    }
  } catch {
    throw new AgentExitUnconfirmed();
  } finally {
    clearTimeout(force);
  }
}

export function agentCommandDeadline(
  child: Parameters<typeof finishAgentCommand>[0],
  timeoutMs: number,
  timedOut?: () => void,
) {
  let stopping: Promise<boolean> | undefined;
  const timer = setTimeout(() => {
    timedOut?.();
    stopping = finishAgentCommand(child).then(
      () => true,
      () => false,
    );
  }, timeoutMs);
  return async () => {
    clearTimeout(timer);
    if (!stopping) return finishAgentCommand(child);
    if (!(await stopping)) throw new AgentExitUnconfirmed();
  };
}
