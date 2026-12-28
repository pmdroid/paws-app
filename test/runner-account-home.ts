import { chmodSync } from "node:fs";
import { markRunnerAccountSignedIn, openRunnerAccountHome } from "../src/runner-execution";
import { agentRunner } from "../src/plugins";
import type { RunnerAccount } from "../src/runner-protocol";

export const RUNNER_ACCOUNT: RunnerAccount = {
  accountId: "01J00000000000000000000001",
  bindingId: "01J00000000000000000000002",
};

export function signInRunnerAccount(
  home: string,
  agent: string,
  account: RunnerAccount = RUNNER_ACCOUNT,
): string {
  if (!agentRunner(agent)) throw new Error("Unknown agent");
  chmodSync(home, 0o700);
  const accountHome = openRunnerAccountHome(home, account, agent, { signIn: true });
  markRunnerAccountSignedIn(accountHome, account, agent);
  return accountHome;
}

export function codexSignIn(at: number, id = "first") {
  return JSON.stringify({
    tokens: {
      account_id: id,
      access_token: "example-access-" + at,
      refresh_token: "example-replacement-" + at,
    },
    last_refresh: new Date(at * 1000).toISOString(),
  });
}
