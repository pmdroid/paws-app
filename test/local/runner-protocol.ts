import { runnerAgentRules } from "../../src/plugins";
import { join } from "node:path";
import { openDatabase } from "../../src/runner-journal";
import {
  runnerCommandEnvelope,
  checkRunnerCommand,
  type RunnerCommand,
  type RunnerCommandVerifier,
} from "../../src/runner-protocol";

export function probeRunnerProtocol(
  root: string,
  observe: (name: string, passed: boolean, observed: unknown) => void,
) {
  const command: RunnerCommand = {
    id: "runner-command-1",
    type: "run",
    runnerId: "paired-runner-1",
    workspaceId: "workspace-1",
    issuedAt: 1000,
    expiresAt: 2000,
    runId: "run-1",
    itemId: "item-1",
    generation: 3,
    repository: { id: "local/fixture", baseSha: "a".repeat(40) },
    profile: { agent: "claude", model: null },
    prompt: "Preserve every row.",
  };
  const envelope = runnerCommandEnvelope(command);
  const path = join(root, "runner-command-replay.db");
  let db = openDatabase(path);
  db.run("CREATE TABLE command_receipt (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT");
  const context: RunnerCommandVerifier = {
    agentRules: runnerAgentRules,
    runnerId: command.runnerId,
    workspaceId: command.workspaceId,
    now: 1500,
    allowedRepositories: ["local/fixture"],
    claimCommand: (id, expiresAt) =>
      db.run("INSERT INTO command_receipt VALUES (?,?) ON CONFLICT DO NOTHING", [id, expiresAt])
        .changes === 1,
  };
  try {
    const accepted = checkRunnerCommand(envelope, context);
    db.close();
    db = openDatabase(path);
    const replay = checkRunnerCommand(envelope, context);
    observe(
      "runner command accepts once and its replay fence survives SQLite reopen",
      accepted.ok && !replay.ok && replay.reason === "replayed",
      {
        accepted: accepted.ok,
        commandId: accepted.ok ? accepted.command.id : null,
        replay,
        receipts: db.query("SELECT * FROM command_receipt").all(),
      },
    );
    const second = runnerCommandEnvelope({ ...command, id: "runner-command-2" });
    const mismatch = checkRunnerCommand(second, {
      ...context,
      runnerId: "different-runner",
    });
    const denied = checkRunnerCommand(second, {
      ...context,
      allowedRepositories: [],
    });
    const expired = checkRunnerCommand(second, {
      ...context,
      now: 2000,
    });
    const unknown = checkRunnerCommand({ ...second, signature: "fixture" }, context);
    const admitted = checkRunnerCommand(second, context);
    observe(
      "runner command checks enforce identity, repository and expiry without consuming rejected commands",
      !mismatch.ok &&
        mismatch.reason === "identity_mismatch" &&
        !denied.ok &&
        denied.reason === "repository_denied" &&
        !expired.ok &&
        expired.reason === "expired" &&
        !unknown.ok &&
        unknown.reason === "invalid_envelope" &&
        admitted.ok,
      { mismatch, denied, expired, unknown, admitted: admitted.ok },
    );
  } finally {
    db.close();
  }
}
