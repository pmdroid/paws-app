import { agentRunner, runnerAgents } from "../plugins";

const profiles = runnerAgents.map((agent) => agentRunner(agent).access);

export const ACCOUNT_SECRET_VARIABLES = profiles.flatMap((profile) => profile.secretVariables);

export const AGENT_HOME_VARIABLES = profiles.flatMap(({ homeVariable }) => homeVariable ?? []);

export function agentAccessProfile(agent: string) {
  return agentRunner(agent)?.access;
}

// Invariant: Every known agent's folders stay private, whether or not it is installed.
export const AGENT_PRIVATE_FOLDERS: readonly string[] = [
  ".paws",
  ...profiles.flatMap((profile) => profile.folders),
];
