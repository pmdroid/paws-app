import { journalCaught } from "../journal";
import { constants } from "node:fs";
import { access, chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TurnHook } from "./types";
import type { InferenceRoute } from "../runner-protocol";
import { routeFits } from "./env";
import type { RunAgentOptions } from "./types";
import { agentRunner, type AgentTurnStart } from "../plugins";
import { installWorkspaceHooks } from "./workspace-hooks";

export const DEFAULT_STOP_HOOK_REFUSALS = 3;
export const DEFAULT_CLOSEOUT_UNAVAILABLE = 3;

export const CLOSEOUT_STOP_TIMEOUT_SECONDS = 30;
const CLOSEOUT_STOP_WAIT_SECONDS = 25;

export const CLOSEOUT_UNAVAILABLE_MESSAGE =
  "Closeout status is unavailable. Commit your work and end the turn. Paws runs Closeout after the turn. Do not ask a person to restore Closeout status.";

export const CLOSEOUT_FINISH_ALLOW = "{}";

export const CLOSEOUT_FINISH_UNAVAILABLE = JSON.stringify({
  decision: "block",
  reason: CLOSEOUT_UNAVAILABLE_MESSAGE,
});

type AgentTurn = {
  agent: string;
  runDirectory: string;
  sourceEnv: NodeJS.ProcessEnv;
  // Why: The folder that holds each agent's versioned skill folder.
  skills?: string;
  turnHome?: string;
  networkAccess?: boolean;
  route?: InferenceRoute;
};

export function closeoutFinishLine(report: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(report);
  } catch (caughtError1) {
    journalCaught(caughtError1, "closeout-hook.closeoutFinishLine.parse", null);
    return CLOSEOUT_FINISH_UNAVAILABLE;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return CLOSEOUT_FINISH_UNAVAILABLE;
  }
  const record = parsed as Record<string, unknown>;
  if (record.unavailable === true) return CLOSEOUT_FINISH_UNAVAILABLE;
  const pending = record.pending;
  const blocked = record.blocked;
  if (!Array.isArray(pending) || pending.some((id) => typeof id !== "string" || id.length === 0)) {
    return CLOSEOUT_FINISH_UNAVAILABLE;
  }
  if (blocked !== null && typeof blocked !== "string") return CLOSEOUT_FINISH_UNAVAILABLE;
  const ids = pending.filter((id): id is string => typeof id === "string");
  const required = (Array.isArray(record.required) ? record.required : []).filter(
    (item) => item?.holds_turn !== false,
  );
  const onlyExhausted =
    ids.length === 0 &&
    required.some((item) => item?.status === "exhausted") &&
    required.every(
      (item) =>
        item?.status === "exhausted" ||
        item?.status === "passed" ||
        item?.status === "deferred" ||
        item?.status === "from_ci" ||
        item?.status === "carried" ||
        item?.kind === "review",
    );
  if (onlyExhausted) return CLOSEOUT_FINISH_ALLOW;
  if (typeof blocked === "string" && blocked.length > 0) {
    const lead = blocked.startsWith("Cannot finish yet.")
      ? blocked
      : `Cannot finish yet. ${blocked}`;
    const extra =
      ids.length === 0
        ? ""
        : `${lead.endsWith(".") ? "" : "."} Pending checks: ${ids.join(", ")}. Call list_checks before using run_check.`;
    return block(`${lead}${extra}`);
  }
  if (ids.length > 0) {
    const joined = ids.join(", ");
    const sentence =
      ids.length === 1 ? `Check ${joined} is not finished.` : `Checks ${joined} are not finished.`;
    return block(`Cannot finish yet. ${sentence} Call list_checks before using run_check.`);
  }
  return CLOSEOUT_FINISH_ALLOW;
}

/* Why: The stop hook the agent runs: a self-contained TypeScript file for Bun, importing only
 * Node built-ins, so it reads nothing from the Paws tree and a Paws update mid-run cannot change
 * it.
 */
export function closeoutStopScript(
  socketPath: string,
  bunPath: string,
  waitMs = CLOSEOUT_STOP_WAIT_SECONDS * 1000,
): string {
  return `#!${bunPath}
import { connect } from "node:net";

const SOCKET = ${JSON.stringify(socketPath)};
const UNAVAILABLE = ${JSON.stringify(CLOSEOUT_FINISH_UNAVAILABLE)};
const WAIT_MS = ${waitMs};
const MAX_BYTES = 65536;

let done = false;
function finish(line: string): void {
  if (done) return;
  done = true;
  process.stdout.write(\`\${line}\\n\`, () => process.exit(0));
}

function decide(data: Buffer): string {
  const message: unknown = JSON.parse(data.toString("utf8").split("\\n", 1)[0] ?? "");
  if (!message || typeof message !== "object" || Array.isArray(message)) return UNAVAILABLE;
  const answer = (message as Record<string, unknown>).answer;
  if (typeof answer !== "string") return UNAVAILABLE;
  const decision: unknown = JSON.parse(answer);
  if (!decision || typeof decision !== "object" || Array.isArray(decision)) return UNAVAILABLE;
  const record = decision as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys === "") return "{}";
  if (keys === "decision,reason" && record.decision === "block" && typeof record.reason === "string")
    return JSON.stringify({ decision: "block", reason: record.reason });
  return UNAVAILABLE;
}

process.stdin.on("data", () => {});
process.stdin.on("error", () => {});
setTimeout(() => finish(UNAVAILABLE), WAIT_MS);
try {
  let data = Buffer.alloc(0);
  const settle = () => {
    try {
      finish(decide(data));
    } catch {
      finish(UNAVAILABLE);
    }
  };
  const client = connect(SOCKET, () =>
    client.write('{"id":1,"tool":"closeout_finish","arguments":{}}\\n'),
  );
  client.on("data", (chunk: Buffer) => {
    data = Buffer.concat([data, chunk]);
    if (data.includes(10) || data.length >= MAX_BYTES) {
      client.destroy();
      settle();
    }
  });
  client.on("end", settle);
  client.on("error", () => finish(UNAVAILABLE));
} catch {
  finish(UNAVAILABLE);
}
`;
}

function turnInput({
  agent,
  runDirectory,
  sourceEnv,
  skills,
  turnHome,
  networkAccess,
  route,
}: AgentTurn) {
  if (route && !routeFits(agent, route)) throw new Error("This agent can't use this route.");
  return {
    runDirectory,
    sourceEnv,
    skills,
    turnHome,
    networkAccess: networkAccess ?? false,
    route,
  };
}

export async function prepareAgentTurn(input: AgentTurn): Promise<AgentTurnStart> {
  const side = agentRunner(input.agent);
  if (!side) return { env: {} };
  return side.startTurn({ ...turnInput(input), stop: null, hooks: [] });
}

export async function installCloseoutStopHook(
  input: AgentTurn & {
    socketPath: string;
    // Invariant: Registered workspace hooks. Each one runs after Closeout's, never in its place.
    workspaceHooks?: readonly TurnHook[];
    closeoutStopLimits?: RunAgentOptions["closeoutStopLimits"];
    waitMs?: number;
  },
): Promise<(AgentTurnStart & { scriptPath: string }) | undefined> {
  const side = agentRunner(input.agent);
  if (!side?.hooks) return undefined;
  const bunPath = process.execPath;
  try {
    await access(bunPath, constants.X_OK);
  } catch (error) {
    throw new Error(`the closeout stop hook runs with Bun at ${bunPath}, which is not executable`, {
      cause: error,
    });
  }
  await mkdir(input.runDirectory, { recursive: true, mode: 0o700 });
  const scriptPath = join(input.runDirectory, "closeout-stop.ts");
  await writeFile(scriptPath, closeoutStopScript(input.socketPath, bunPath, input.waitMs), {
    mode: 0o700,
  });
  await chmod(scriptPath, 0o700);
  const hooks = await installWorkspaceHooks({
    agent: input.agent,
    side: side.hooks,
    hooks: input.workspaceHooks ?? [],
    runDirectory: input.runDirectory,
    ...(input.skills && side.skillFolder ? { skills: join(input.skills, side.skillFolder) } : {}),
  });
  const limits = input.closeoutStopLimits;
  const stop = {
    bunPath,
    scriptPath,
    timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS,
    blocks: Math.max(
      (limits?.refusals ?? DEFAULT_STOP_HOOK_REFUSALS) + 1,
      limits?.unavailable ?? DEFAULT_CLOSEOUT_UNAVAILABLE,
    ),
  };
  return { scriptPath, ...(await side.startTurn({ ...turnInput(input), stop, hooks })) };
}

function block(reason: string): string {
  return JSON.stringify({ decision: "block", reason });
}
