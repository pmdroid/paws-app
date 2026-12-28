import { SavedWorkNotOnBranch, UserFacingError } from "../core";
import { agentLabel, type Q } from "../db";

export const UNCHANGING_ERROR_REASON = "unchanging_error";
// Invariant: Open questions store this value.
export const GONE_AGENT_REASON = "retired_agent";
export const UNCHANGING_ERROR_RETRY = "Retry";
export const UNCHANGING_ERROR_STOP = "Stop";
export const SAVED_WORK_REASON = "saved_work_not_on_branch";
export const CONTINUE_FROM_TIP = "Continue from the branch tip";

export function savedWorkNotOnBranchIn(error: unknown): SavedWorkNotOnBranch | null {
  for (let current = error, depth = 0; current instanceof Error && depth < 5; depth++) {
    if (current instanceof SavedWorkNotOnBranch) return current;
    current = current.cause;
  }
  return null;
}

export function savedWorkQuestion(error: SavedWorkNotOnBranch, identifier: string): string {
  return `${identifier} can't continue: ${error.message} Waiting won't change this. Choose ${CONTINUE_FROM_TIP} to drop the saved work and start from ${error.tip.slice(0, 7)}, or stop.`;
}

const NO_RUNNER = /^No paired runner can run (\S+) for this issue right now: (.+)\. Check runner/;
const SIGNED_OUT = /^(agent not signed in|agent account sign-in needs repair)$/;
const ACCESS_DENIED =
  /authentication failed|repository not found|\baccess denied\b|permission to \S+ denied|could not read username|returned error: 40[134]\b/i;

export function unchangingErrorQuestion(
  q: Pick<Q, "agentProviders">,
  error: unknown,
  identifier: string,
  owner = "the issue owner",
): string | null {
  for (let current = error, depth = 0; depth < 4; depth += 1) {
    if (typeof current !== "object" || current === null) return null;
    const found = signedOut(q, current, owner) ?? accessDenied(current);
    if (found)
      return `${identifier} can't continue: ${found} Waiting won't change this. Fix it and choose Retry, or stop.`;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function signedOut(q: Pick<Q, "agentProviders">, error: object, owner: string): string | null {
  if (!(error instanceof UserFacingError)) return null;
  const match = NO_RUNNER.exec(error.message);
  if (!match) return null;
  const reasons = match[2]!.split(/[;,] /).map((part) => part.split(": ").at(-1)!.trim());
  if (!reasons.every((reason) => SIGNED_OUT.test(reason))) return null;
  return `no runner has a signed-in ${match[1]} account (${match[2]}). Sign in a ${agentLabel(q, match[1]!)} account for ${owner} in Settings › Agent accounts.`;
}

function accessDenied(error: object): string | null {
  const { name, stderr } = error as { name?: unknown; stderr?: unknown };
  if (name !== "GitError" || typeof stderr !== "string" || !ACCESS_DENIED.test(stderr)) return null;
  const line = stderr
    .split("\n")
    .find((entry) => ACCESS_DENIED.test(entry))!
    .trim();
  return `GitHub refused access to the repository (${line}). Check the GitHub App's repository access.`;
}

export function signedOutQuestion(identifier: string, agent: string, message: string): string {
  return `${identifier} can't continue: ${agent} reported its sign-in is missing or expired. ${message.trim()} Waiting won't change this. Choose Retry once it's signed in, or stop.`;
}

export function unusableKeyQuestion(identifier: string, agent: string, provider: string): string {
  return `${identifier} can't continue: ${agent} couldn't use its ${provider} API key. The key was refused, or the runner has none. Save a new key under Settings › Agent accounts. Waiting won't change this. Choose Retry once it's saved, or stop.`;
}

export function databaseUnavailableQuestion(identifier: string, message: string): string {
  return `${identifier} can't continue: Paws couldn't reach its database for more than 30 minutes (${message.trim()}). Check that Postgres is running, then choose Retry, or stop.`;
}
