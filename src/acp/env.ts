import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { journal, journalCaught } from "../journal";
import { isAbsolute, join, sep } from "node:path";
import { OpenRouterRouteSchema, type OpenRouterRoute } from "../runner-protocol";
import {
  ACCOUNT_SECRET_VARIABLES,
  agentAccessProfile,
  type AgentCredentialPath,
} from "./access-profiles";

export const ALLOWED_AGENT_ENV: readonly string[] = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_COLLATE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "npm_config_cache",
  "PIP_CACHE_DIR",
  "NODE_COMPILE_CACHE",
  "NODE_EXTRA_CA_CERTS",
  "MISE_DATA_DIR",
  "MISE_CACHE_DIR",
  "PAWS_RUNTIME_PATH",
  /* Security: A local Docker socket only, such as the runner's rootless daemon; see
   * `isLocalDockerHost`.
   */
  "DOCKER_HOST",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "ComSpec",
  "COMSPEC",
  "PATHEXT",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
];
const ALLOWED_ENV = new Set(ALLOWED_AGENT_ENV);

const PROXY_ENV = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
]);

// Invariant: True for tokens, cloud keys, and ssh-agent sockets that must not reach an agent.
export function isBlockedEnv(key: string): boolean {
  return !ALLOWED_ENV.has(key);
}

/* Why: Environment for a spawned adapter. `HOME` is kept so the adapter can use the developer's existing login. */
export function minimalAgentEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value == null) continue;
    if (isBlockedEnv(key)) continue;
    if (PROXY_ENV.has(key) && !isBenignProxy(value)) continue;
    if (key === "DOCKER_HOST" && !isLocalDockerHost(value)) continue;
    env[key] = value;
  }
  return env;
}

function isLocalDockerHost(value: string): boolean {
  return /^unix:\/\/\/[A-Za-z0-9._/-]+$/.test(value) && !value.split("/").includes("..");
}

function isBenignProxy(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:", "socks:", "socks4:", "socks5:", "socks5h:"].includes(url.protocol) &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password &&
      (!url.pathname || url.pathname === "/") &&
      !url.search &&
      !url.hash
    );
  } catch (caughtError1) {
    journalCaught(caughtError1, "env.isBenignProxy.includes", null);
    return false;
  }
}

export function accountHomeEnv(
  home: string,
  disk?: { cache: string; state: string } | null,
): Record<string, string> {
  const cache = disk?.cache;
  return {
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: disk?.state ?? join(home, ".local", "state"),
    XDG_CACHE_HOME: cache ?? join(home, ".cache"),
    ...(cache
      ? {
          BUN_INSTALL_CACHE_DIR: join(cache, "bun"),
          npm_config_cache: join(cache, "npm"),
          PIP_CACHE_DIR: join(cache, "pip"),
        }
      : {}),
  };
}

const setup = ".claude/paws-oauth.json";
const keyFile = ".paws/api-key.json";
type CredentialPath = typeof setup | typeof keyFile | AgentCredentialPath;
const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;

function unreadable(path: CredentialPath) {
  return new Error(`The account's ${path} is unreadable`);
}

// Security: Pin each ancestor until the next directory is open, including the account binding.
function openHome(home: string): number | null {
  const invalid = new Error("Invalid account home");
  if (!isAbsolute(home)) throw invalid;
  let directory = openSync("/", directoryFlags);
  try {
    for (const part of home.split(sep).filter(Boolean)) {
      if (part === "..") throw invalid;
      const next = openSync(`/proc/self/fd/${directory}/${part}`, directoryFlags);
      closeSync(directory);
      directory = next;
    }
    return directory;
  } catch (error) {
    closeSync(directory);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw invalid;
  }
}

function readCredential(home: number, path: CredentialPath): Record<string, unknown> | null {
  const folders = path.split("/");
  const name = folders.pop()!;
  let parent: number | undefined;
  let file: number | undefined;
  try {
    for (const folder of folders) {
      const next = openSync(`/proc/self/fd/${parent ?? home}/${folder}`, directoryFlags);
      if (parent !== undefined) closeSync(parent);
      parent = next;
    }
    file = openSync(
      `/proc/self/fd/${parent}/${name}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 196_608) throw unreadable(path);
    const data = Buffer.alloc(info.size + 1);
    let size = 0;
    while (size < data.length) {
      const n = readSync(file, data, size, data.length - size, null);
      if (!n) break;
      size += n;
    }
    const after = fstatSync(file);
    if (size !== info.size || after.ctimeMs !== info.ctimeMs || after.nlink !== 1)
      throw unreadable(path);
    const parsed: unknown = JSON.parse(data.toString("utf8", 0, size));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw unreadable(path);
    return parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // Security: JSON parser messages can contain the credential itself.
    throw unreadable(path);
  } finally {
    if (file !== undefined) closeSync(file);
    if (parent !== undefined) closeSync(parent);
  }
}

export function accountSecretValues(env: Record<string, string>): string[] {
  return ACCOUNT_SECRET_VARIABLES.flatMap((name) => (env[name] ? [env[name]] : []));
}

export function accountAgentEnv(
  agent: string,
  home: string,
  route?: OpenRouterRoute,
): Record<string, string> {
  if (
    route !== undefined &&
    (!OpenRouterRouteSchema.safeParse(route).success || route.agent !== agent)
  )
    throw unreadable(keyFile);
  const profile = agentAccessProfile(agent);
  if (!profile) return {};
  const directory = openHome(home);
  if (directory === null) {
    if (route) throw unreadable(keyFile);
    return {};
  }
  try {
    const credential = readCredential(directory, keyFile);
    if (!Bun.deepEquals(credential?.route, route, true)) throw unreadable(keyFile);
    if (!route && profile.oauthVariable) {
      const oauth = readCredential(directory, setup);
      if (oauth) {
        if (
          oauth.kind !== "oauth_token" ||
          typeof oauth.token !== "string" ||
          !/^sk-ant-oat01-[A-Za-z0-9_-]+$/.test(oauth.token)
        )
          throw unreadable(setup);
        return { [profile.oauthVariable]: oauth.token };
      }
    }
    if (credential?.kind !== "api_key" || credential.agent !== agent) {
      if (route) throw unreadable(keyFile);
      return {};
    }
    if (
      typeof credential.key !== "string" ||
      credential.key.includes("\0") ||
      !/^\S{1,512}$/.test(credential.key)
    ) {
      if (route) throw unreadable(keyFile);
      journal(`agent account API key in ${join(home, keyFile)} is malformed; no key set`);
      return {};
    }
    if (route && "openRouterKeyVariable" in profile)
      return {
        [profile.openRouterKeyVariable]: credential.key,
        [profile.keyVariable]: "",
        ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
        ANTHROPIC_MODEL: route.model,
        ANTHROPIC_DEFAULT_MODEL: route.model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: route.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: route.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: route.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: route.model,
        CLAUDE_CODE_SUBAGENT_MODEL: route.model,
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
      };
    return { [profile.keyVariable]: credential.key };
  } finally {
    closeSync(directory);
  }
}

export function openCodeModelEnv(agent: string, model: string | null): Record<string, string> {
  if (agent !== "opencode" || !model?.startsWith("openrouter/")) return {};
  const models = { [model.slice("openrouter/".length)]: {} };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ model, provider: { openrouter: { models } } }),
  };
}

// Security: Read only the active profile's fixed files for masking. Never add these values to the environment.
export function nativeAccountValues(home: string, agent: string): string[] {
  const profile = agentAccessProfile(agent);
  if (!profile) return [];
  const directory = openHome(home);
  if (directory === null) return [];
  try {
    const values: string[] = [];
    const collect = (input: unknown) => {
      if (!input || typeof input !== "object") return;
      for (const [name, value] of Object.entries(input)) {
        if (typeof value === "string") {
          if (
            /^(?:(?:access|refresh|id)_?token|access|refresh|(?:openai_)?api_?key|key|token)$/i.test(
              name,
            )
          )
            values.push(value);
        } else collect(value);
      }
    };
    for (const path of profile.credentials) collect(readCredential(directory, path));
    return values;
  } finally {
    closeSync(directory);
  }
}
