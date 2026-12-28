import { agentRunner, signInFiles, signInModes } from "../plugins";
import { API_KEY_FILE, type RunnerAgentCredentialFiles } from "../runner-protocol";

// Security: Only an agent that ships with the runner has a profile. External providers use the separate access-only file.
export function runnerCredentialProfile(agent: string) {
  const side = agentRunner(agent);
  if (!side) throw new Error("Unknown runner credential profile");
  const files = signInFiles(side);
  const modes = signInModes(side);
  const { state, stored } = side.signIn;
  // Why: The setup token wins over the other sign-ins, and a running turn already read it from its environment.
  const setupToken = side.access.setupToken?.file ?? null;
  return {
    id: agent,
    label: side.label,
    files,
    modes,
    state,
    setupToken,
    validate(input: RunnerAgentCredentialFiles) {
      const unsafe = () => new Error("Agent sign-in is unsafe");
      const seen = new Set<string>();
      for (const file of input) {
        if (!files.includes(file.path) || seen.has(file.path)) throw unsafe();
        seen.add(file.path);
      }
      if (state && seen.size === 1 && seen.has(state))
        throw new Error(`Missing ${side.label} sign-in`);
      if (seen.has(API_KEY_FILE) && seen.has(stored)) throw unsafe();
      if (modes.filter((path) => path !== setupToken && seen.has(path)).length > 1) throw unsafe();
      return seen;
    },
  };
}
