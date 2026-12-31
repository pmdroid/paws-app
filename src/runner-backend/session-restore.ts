import { runnerStandingSteps, storedRunnerNameSteps, type Db, agentFacts, agentLabel } from "../db";
import type { SessionRestoreFailure } from "../executions";

export async function runnerGoneReason(
  store: Db,
  runnerId: string,
  onlineSince: number,
): Promise<string> {
  const runner = await store.run((q) => runnerStandingSteps(q, runnerId));
  if (!runner) return "is gone";
  if (runner.revokedAt !== null || runner.status === "revoked") return "was revoked";
  if (runner.status === "draining") return "is draining";
  if (runner.status === "paused") return "is paused";
  if ((runner.lastSeenAt ?? 0) <= onlineSince) return "is offline";
  return "is unavailable";
}

export async function sessionMoveNotice(input: {
  store: Db;
  from: string;
  to: string;
  gone?: string;
  agent: string;
  outcome:
    | { restored: true; turn: number }
    | {
        restored: false;
        failure: SessionRestoreFailure;
        versions?: { saved: string; savedOn: string; target: string };
      };
}): Promise<string> {
  const name = async (id: string) =>
    (await input.store.run((q) => storedRunnerNameSteps(q, id))) ?? id;
  const to = await name(input.to);
  const from = await name(input.from);
  const moved =
    input.from === input.to
      ? `On ${to}.`
      : input.gone === undefined
        ? `Moved from ${from} to ${to}.`
        : `Moved this run to ${to} because ${from} ${input.gone}.`;
  const { outcome } = input;
  const agent = agentLabel(input.store, input.agent);
  const database = agentFacts(input.store, input.agent)?.turnDatabase === true;
  const session = database ? `${agent} session` : "session";
  if (outcome.restored)
    return `${moved} Continuing the ${database ? session : "agent's session"} from turn ${outcome.turn}.\n`;
  const savedOn =
    outcome.versions && outcome.versions.saved !== outcome.versions.target
      ? await name(outcome.versions.savedOn)
      : undefined;
  const reason = {
    no_snapshot: "no saved session",
    other_account: `${to} is signed in to a different ${agent} account`,
    not_installed: `${agent} isn't installed on ${to}`,
    download: "the saved session couldn't be downloaded",
    integrity: "the saved session didn't match its checksum",
    unpack: database
      ? "the runner could not safely import the session and preserved any existing child sessions"
      : "the saved session held a file outside its session folder",
    load: !outcome.versions
      ? "the saved session didn't load"
      : outcome.versions.saved !== outcome.versions.target
        ? `the saved session didn't load: ${agent} ${outcome.versions.saved} on ${savedOn}, ${outcome.versions.target} on ${to}`
        : "the agent started a new session instead of loading the saved one",
  }[outcome.failure];
  return `${moved} Starting a new ${session} from the last pushed commit: the earlier session couldn't be restored (${reason}).\n`;
}
