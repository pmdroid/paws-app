import { journalCaught } from "../journal";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse, stringify, type TomlTable } from "smol-toml";
import type { WorkspaceHook } from "../core";
import { InferenceRouteSchema, type InferenceRoute } from "../runner-protocol";
import type { RunAgentOptions } from "./types";
import {
  codexHookTrust,
  installWorkspaceHooks,
  mergeHooks,
  type AgentHooks,
  type InstalledWorkspaceHook,
} from "./workspace-hooks";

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

export type CloseoutStopAgent = "claude" | "codex" | "opencode";

export type InstalledCloseoutStopHook = {
  scriptPath: string;
  env: Record<string, string>;
  sessionMeta?: Record<string, unknown>;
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

export function codexStopHookTrustHash(command: string, timeoutSeconds: number): string {
  return codexHookHash({
    event_name: "stop",
    hooks: [{ async: false, command, timeout: timeoutSeconds, type: "command" }],
  });
}

export function codexHookHash(body: Record<string, unknown>): string {
  return `sha256:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
}

export function codexConfigWithTrustedHooks(
  source: string,
  trusted: readonly { key: string; hash: string }[],
): string {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  let table = "";
  let featuresHeader = -1;
  let featuresInline = -1;
  let hooksAssignment = -1;
  let dotted = false;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    const header = /^\[([^[\]]+)]\s*(?:#.*)?$/.exec(trimmed);
    if (header?.[1]) {
      table = header[1].trim();
      if (table === "features" && featuresHeader < 0) featuresHeader = index;
      continue;
    }
    if (table === "features" && /^hooks\s*=/.test(trimmed) && hooksAssignment < 0) {
      hooksAssignment = index;
      dotted = false;
      continue;
    }
    if (table !== "") continue;
    if (/^features\.hooks\s*=/.test(trimmed) && hooksAssignment < 0) {
      hooksAssignment = index;
      dotted = true;
      continue;
    }
    if (/^features\s*=\s*\{/.test(trimmed) && featuresInline < 0) {
      featuresInline = index;
      if (/hooks\s*=/.test(trimmed) && hooksAssignment < 0) hooksAssignment = index;
    }
  }
  if (hooksAssignment >= 0) {
    const current = lines[hooksAssignment] ?? "";
    lines[hooksAssignment] = dotted
      ? "features.hooks = true"
      : current.trim().startsWith("features")
        ? current.replace(/hooks\s*=\s*false\b/, "hooks = true")
        : "hooks = true";
  } else if (featuresHeader >= 0) {
    lines.splice(featuresHeader + 1, 0, "hooks = true");
  } else if (featuresInline >= 0) {
    const current = lines[featuresInline] ?? "";
    lines[featuresInline] = current.replace(/\s*\}\s*$/, ", hooks = true }");
  } else {
    if (lines.length > 0) lines.push("");
    lines.push("[features]", "hooks = true");
  }
  for (const { key, hash } of trusted) {
    const quoted = key.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
    lines.push(
      "",
      `[hooks.state."${quoted}"]`,
      `trusted_hash = ${JSON.stringify(hash)}`,
      "enabled = true",
    );
  }
  return `${lines.join("\n")}\n`;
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

export function closeoutStopCommand(bunPath: string, scriptPath: string): string {
  return `${shellQuote(bunPath)} ${shellQuote(scriptPath)}`;
}

export async function installCloseoutStopHook(input: {
  agent: CloseoutStopAgent;
  runDirectory: string;
  socketPath: string;
  sourceEnv: NodeJS.ProcessEnv;
  // Invariant: Registered workspace hooks. Each one runs after Closeout's, never in its place.
  workspaceHooks?: readonly WorkspaceHook[];
  skillRoot?: string;
  codexSkills?: string;
  codexTurnHome?: string;
  route?: InferenceRoute;
  codexNetworkAccess?: boolean;
  closeoutStopLimits?: RunAgentOptions["closeoutStopLimits"];
  waitMs?: number;
}): Promise<InstalledCloseoutStopHook | undefined> {
  if (input.agent === "opencode") return undefined;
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
  const workspace = await installWorkspaceHooks({
    agent: input.agent,
    hooks: input.workspaceHooks ?? [],
    runDirectory: input.runDirectory,
    skillRoot: input.skillRoot,
  });
  if (input.agent === "claude") {
    return {
      scriptPath,
      env: {},
      sessionMeta: claudeStopMeta(
        bunPath,
        scriptPath,
        workspace,
        input.closeoutStopLimits,
        !!input.route,
      ),
    };
  }
  const command = !input.route
    ? closeoutStopCommand(bunPath, scriptPath)
    : `unset OPENAI_API_KEY && exec ${shellQuote(bunPath)} --no-env-file ${shellQuote(scriptPath)}`;
  const document = codexHooksDocument(command, workspace);
  return { scriptPath, env: await installCodexRunHome(input, document) };
}

function claudeStopMeta(
  bunPath: string,
  scriptPath: string,
  workspace: readonly InstalledWorkspaceHook[],
  limits: RunAgentOptions["closeoutStopLimits"],
  routed: boolean,
): Record<string, unknown> {
  return {
    claudeCode: {
      options: {
        settingSources: ["user", "project"],
        settings: {
          hooks: mergeHooks(
            {
              hooks: [
                {
                  type: "command",
                  command: routed ? "/usr/bin/env" : bunPath,
                  args: routed
                    ? ["-u", "ANTHROPIC_AUTH_TOKEN", bunPath, "--no-env-file", scriptPath]
                    : [scriptPath],
                  timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS,
                },
              ],
            },
            workspace,
            (hook) => ({ command: hook.interpreter, args: [hook.scriptPath] }),
          ),
        },
        env: {
          CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: String(
            Math.max(
              (limits?.refusals ?? DEFAULT_STOP_HOOK_REFUSALS) + 1,
              limits?.unavailable ?? DEFAULT_CLOSEOUT_UNAVAILABLE,
            ),
          ),
        },
      },
    },
  };
}

function codexHooksDocument(
  command: string,
  workspace: readonly InstalledWorkspaceHook[],
): { hooks: AgentHooks } {
  return {
    hooks: mergeHooks(
      {
        hooks: [{ type: "command", command, timeout: CLOSEOUT_STOP_TIMEOUT_SECONDS }],
      },
      workspace,
      (hook) => ({ command: hook.scriptPath }),
    ),
  };
}

function codexSourceHome(env: NodeJS.ProcessEnv): string | undefined {
  const configured = env.CODEX_HOME?.trim();
  if (configured) return resolve(configured);
  const home = env.HOME?.trim();
  if (home) return join(resolve(home), ".codex");
  return undefined;
}

// Why: Codex keeps names such as `openai` for itself, so every provider goes by `paws` here.
const CODEX_ROUTE = "paws";

function codexRouteConfig(route: InferenceRoute) {
  const { agent, baseUrl, model, provider } = InferenceRouteSchema.parse(route);
  if (agent !== "codex") throw new Error("This route is for another agent.");
  return stringify({
    model,
    review_model: model,
    model_provider: CODEX_ROUTE,
    model_providers: {
      [CODEX_ROUTE]: {
        name: provider,
        base_url: baseUrl,
        env_key: "OPENAI_API_KEY",
        wire_api: "responses",
      },
    },
    agents: { default_subagent_model: model },
    memories: { extract_model: model, consolidation_model: model, generate_memories: false },
    features: {
      multi_agent: false,
      multi_agent_v2: false,
      memories: false,
      api_key_model_discovery: false,
    },
    shell_environment_policy: { filters: { OPENAI_API_KEY: "exclude" } },
  });
}

export async function installCodexRunHome(
  input: {
    runDirectory: string;
    sourceEnv: NodeJS.ProcessEnv;
    codexSkills?: string;
    codexTurnHome?: string;
    codexNetworkAccess?: boolean;
    route?: InferenceRoute;
  },
  document?: { hooks: AgentHooks },
): Promise<Record<string, string>> {
  await mkdir(input.runDirectory, { recursive: true, mode: 0o700 });
  const overlay = input.codexTurnHome ?? join(input.runDirectory, "codex-home");
  let config: string;
  const env: Record<string, string> = { CODEX_HOME: overlay };
  if (input.route) {
    config = codexRouteConfig(input.route);
    await mkdir(overlay, { mode: 0o700 });
    if (input.codexSkills) await linkCodexSkills(undefined, overlay, input.codexSkills);
    env.MODEL_PROVIDER = CODEX_ROUTE;
  } else {
    config =
      (await linkCodexHome(
        codexSourceHome(input.sourceEnv),
        overlay,
        input.codexSkills,
        document ? undefined : ["config.toml"],
      )) ?? "";
  }
  if (document) {
    const hooksPath = join(overlay, "hooks.json");
    await replaceCodexFile(hooksPath, JSON.stringify(document) + "\n");
    config = codexConfigWithTrustedHooks(
      config,
      codexHookTrust(hooksPath, document.hooks, codexHookHash),
    );
  }
  await writeCodexRunConfig(overlay, config, input.codexNetworkAccess);
  await chmod(overlay, 0o700);
  return env;
}

async function writeCodexRunConfig(
  overlay: string,
  source: string,
  networkAccess = false,
): Promise<void> {
  const config = parse(source, { integersAsBigInt: true });
  const sandbox = config.sandbox_workspace_write as TomlTable | undefined;
  const updateNetwork = networkAccess || sandbox?.network_access === true;
  if (updateNetwork) config.sandbox_workspace_write = { ...sandbox, network_access: networkAccess };
  const content =
    updateNetwork || Object.hasOwn(config, "approvals_reviewer")
      ? stringify({ ...config, approvals_reviewer: "user" })
      : `approvals_reviewer = "user"\n${source}`;
  await replaceCodexFile(join(overlay, "config.toml"), content);
}

async function replaceCodexFile(path: string, content: string) {
  const temporary = path + "." + randomUUID();
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function linkCodexHome(
  source: string | undefined,
  overlay: string,
  skills?: string,
  replaced: readonly string[] = ["config.toml", "hooks.json"],
): Promise<string | undefined> {
  await mkdir(overlay, { recursive: true, mode: 0o700 });
  if (skills) await linkCodexSkills(source, overlay, skills);
  if (!source) return undefined;
  let entries;
  try {
    entries = await readdir(source, { withFileTypes: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      journalCaught(
        error,
        "closeout-hook.linkCodexHome.readdir",
        null,
        "optional file may be absent",
      );
      return undefined;
    }
    throw error;
  }
  for (const entry of entries) {
    if (replaced.includes(entry.name) || (skills && entry.name === "skills")) continue;
    await linkCodexEntry(join(source, entry.name), join(overlay, entry.name));
  }
  const configPath = join(source, "config.toml");
  try {
    await lstat(configPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      journalCaught(
        error,
        "closeout-hook.linkCodexHome.lstat",
        null,
        "optional file may be absent",
      );
      return undefined;
    }
    throw error;
  }
  return readFile(configPath, "utf8");
}

async function linkCodexSkills(
  source: string | undefined,
  overlay: string,
  skills: string,
): Promise<void> {
  const folder = join(overlay, "skills");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const versioned = await names(skills);
  if (source)
    for (const name of await names(join(source, "skills")))
      if (!versioned.includes(name))
        await linkCodexEntry(join(source, "skills", name), join(folder, name));
  for (const name of versioned) await linkCodexEntry(join(skills, name), join(folder, name));
}

async function linkCodexEntry(source: string, target: string): Promise<void> {
  try {
    await symlink(source, target);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    if ((await lstat(target)).isSymbolicLink() && (await readlink(target)) !== source) throw error;
  }
}

async function names(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      journalCaught(error, "closeout-hook.names.readdir", null, "optional file may be absent");
      return [];
    }
    throw error;
  }
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error) {
    const code = error.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonicalize(source[key]);
    return sorted;
  }
  return value;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function block(reason: string): string {
  return JSON.stringify({ decision: "block", reason });
}
