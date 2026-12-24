import { journalCaught } from "../journal";

export type Runtime = { tool: string; version: string };

export type RuntimeList = { runtimes: Runtime[]; notices: string[] };

export const RUNTIME_FILES = ["mise.toml", ".mise.toml", ".tool-versions"] as const;

export const CORE_RUNTIME_TOOLS = [
  "node",
  "python",
  "go",
  "java",
  "ruby",
  "rust",
  "bun",
  "deno",
] as const;

export const RUNTIME_LIMIT = 32;

const ALIASES: Record<string, string> = { nodejs: "node", golang: "go" };
export const RUNTIME_TOOL = /^(?:[a-z][a-z0-9-]{0,31}:)?[A-Za-z0-9@][A-Za-z0-9@._/+-]{0,199}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

type Entry = { tool: string; versions: unknown[] };

export function parseRuntimeFiles(files: ReadonlyMap<string, Uint8Array>): RuntimeList {
  const notices: string[] = [];
  const chosen = new Map<string, Runtime[]>();
  for (const name of RUNTIME_FILES) {
    const bytes = files.get(name);
    if (bytes === undefined) continue;
    const text = decode(bytes);
    const entries =
      text === undefined
        ? undefined
        : name === ".tool-versions"
          ? toolVersions(text)
          : miseToml(text);
    if (entries === undefined) {
      notices.push(
        `Paws could not parse ${name} on origin/main, so it installs no runtimes from it.`,
      );
      continue;
    }
    for (const entry of entries) {
      const tool = allowedTool(entry.tool);
      if (tool === undefined) {
        notices.push(
          `Paws refused the mise tool ${quote(entry.tool)} in ${name}: it is not a mise tool name.`,
        );
        continue;
      }
      if (chosen.has(tool)) continue;
      const versions: Runtime[] = [];
      for (const value of entry.versions) {
        const os = osList(value);
        if (os === undefined) {
          notices.push(
            `Paws refused the mise tool ${quote(tool)} in ${name}: its os is not a list of strings.`,
          );
          versions.length = 0;
          break;
        }
        if (os !== null && !os.includes("linux")) {
          notices.push(
            `Paws skipped ${quote(tool)}: ${name} limits it to ${os.map(quote).join(", ")}.`,
          );
          continue;
        }
        const version = plainVersion(value);
        if (version === undefined) {
          notices.push(
            `Paws refused the mise tool ${quote(tool)} in ${name}: its version is not a plain version string.`,
          );
          versions.length = 0;
          break;
        }
        if (!versions.some((runtime) => runtime.version === version))
          versions.push({ tool, version });
      }
      if (versions.length) chosen.set(tool, versions);
    }
  }
  const runtimes = [...chosen.values()].flat();
  if (runtimes.length > RUNTIME_LIMIT) {
    notices.push(
      `Paws installs at most ${RUNTIME_LIMIT} runtimes and skipped ${runtimes
        .slice(RUNTIME_LIMIT)
        .map((runtime) => quote(runtime.tool))
        .join(", ")}.`,
    );
    runtimes.length = RUNTIME_LIMIT;
  }
  return { runtimes, notices };
}

function miseToml(text: string): Entry[] | undefined {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (caughtError1) {
    journalCaught(caughtError1, "parse.miseToml.parse", null);
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const tools = parsed.tools;
  if (tools === undefined) return [];
  if (!isRecord(tools)) return undefined;
  return Object.entries(tools).map(([tool, value]) => ({
    tool,
    versions: Array.isArray(value) ? value : [value],
  }));
}

function toolVersions(text: string): Entry[] {
  const entries: Entry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const [tool, ...versions] = line.split(/\s+/);
    entries.push({ tool: tool!, versions });
  }
  return entries;
}

function allowedTool(name: string): string | undefined {
  const bare = name.startsWith("core:") ? name.slice("core:".length) : name;
  const tool = ALIASES[bare] ?? bare;
  if ((CORE_RUNTIME_TOOLS as readonly string[]).includes(tool)) return tool;
  return RUNTIME_TOOL.test(name) ? name : undefined;
}

function plainVersion(value: unknown): string | undefined {
  const version = isRecord(value) ? value.version : value;
  return typeof version === "string" && VERSION.test(version) ? version : undefined;
}

function osList(value: unknown): string[] | null | undefined {
  if (!isRecord(value) || value.os === undefined) return null;
  const os = value.os;
  return Array.isArray(os) && os.length > 0 && os.every((item) => typeof item === "string")
    ? os
    : undefined;
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (caughtError2) {
    journalCaught(caughtError2, "parse.decode", null);
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quote(tool: string): string {
  const clean = tool.replace(/[\p{Cc}`]/gu, "").slice(0, 100);
  return `\`${clean || "?"}\``;
}
