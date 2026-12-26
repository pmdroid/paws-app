export class AgentExitUnconfirmed extends Error {
  constructor() {
    super("Agent command exit could not be confirmed");
  }
}

// Security: An answer on stdout does not mean the CLI has finished rotating its sign-in.
export async function finishAgentCommand(
  child: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "kill" | "exited">,
) {
  const force = setTimeout(() => child.kill("SIGKILL"), 1000);
  try {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    await child.exited;
  } catch {
    throw new AgentExitUnconfirmed();
  } finally {
    clearTimeout(force);
  }
}
