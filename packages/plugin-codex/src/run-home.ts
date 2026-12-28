import { createHash, randomUUID } from "node:crypto";
import {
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
import {
  mergeHooks,
  type AgentHooks,
  type AgentRoute,
  type AgentTurnInput,
  type AgentTurnStart,
} from "../../../src/plugins/api";

export function codexStopCommand(bunPath: string, scriptPath: string): string {
  return `${shellQuote(bunPath)} ${shellQuote(scriptPath)}`;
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

function codexHookTrust(hooksPath: string, document: AgentHooks): { key: string; hash: string }[] {
  const entries: { key: string; hash: string }[] = [];
  const keys = {
    PreToolUse: "pre_tool_use",
    PostToolUse: "post_tool_use",
    Stop: "stop",
    SessionStart: "session_start",
  } as const;
  for (const name of Object.keys(document) as (keyof typeof keys)[])
    for (const [group, entry] of (document[name] ?? []).entries())
      for (const [index, handler] of entry.hooks.entries())
        entries.push({
          key: `${hooksPath}:${keys[name]}:${group}:${index}`,
          hash: codexHookHash({
            event_name: keys[name],
            ...(entry.matcher ? { matcher: entry.matcher } : {}),
            hooks: [{ async: false, ...handler }],
          }),
        });
  return entries;
}

function codexSourceHome(env: AgentTurnInput["sourceEnv"]): string | undefined {
  const configured = env.CODEX_HOME?.trim();
  if (configured) return resolve(configured);
  const home = env.HOME?.trim();
  if (home) return join(resolve(home), ".codex");
  return undefined;
}

// Why: Codex keeps names such as `openai` for itself, so every provider goes by `paws` here.
export const CODEX_ROUTE = "paws";

function codexRouteConfig({ baseUrl, model, provider }: AgentRoute) {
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

export async function startCodexTurn(input: AgentTurnInput): Promise<AgentTurnStart> {
  const { stop, route } = input;
  const document = stop && {
    hooks: mergeHooks(
      {
        type: "command",
        command: route
          ? `unset OPENAI_API_KEY && exec ${shellQuote(stop.bunPath)} --no-env-file ${shellQuote(stop.scriptPath)}`
          : codexStopCommand(stop.bunPath, stop.scriptPath),
        timeout: stop.timeout,
      },
      input.hooks,
      (hook) => ({ command: hook.scriptPath }),
    ),
  };
  const skills = input.skills && join(input.skills, ".codex/skills");
  await mkdir(input.runDirectory, { recursive: true, mode: 0o700 });
  const overlay = input.turnHome ?? join(input.runDirectory, "codex-home");
  let config: string;
  const env: Record<string, string> = { CODEX_HOME: overlay };
  if (route) {
    config = codexRouteConfig(route);
    await mkdir(overlay, { mode: 0o700 });
    if (skills) await linkCodexSkills(undefined, overlay, skills);
    env.MODEL_PROVIDER = CODEX_ROUTE;
  } else {
    config =
      (await linkCodexHome(
        codexSourceHome(input.sourceEnv),
        overlay,
        skills,
        document ? undefined : ["config.toml"],
      )) ?? "";
  }
  if (document) {
    const hooksPath = join(overlay, "hooks.json");
    await replaceCodexFile(hooksPath, JSON.stringify(document) + "\n");
    config = codexConfigWithTrustedHooks(config, codexHookTrust(hooksPath, document.hooks));
  }
  await writeCodexRunConfig(overlay, config, input.networkAccess);
  await chmod(overlay, 0o700);
  return { env };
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
    if (errorCode(error) === "ENOENT") return undefined;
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
    if (errorCode(error) === "ENOENT") return undefined;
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
    if (errorCode(error) === "ENOENT") return [];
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
