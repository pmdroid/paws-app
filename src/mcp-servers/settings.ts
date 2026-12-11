import { join } from "node:path";
import { pawsPaths } from "../config";
import { readSecretFile, removeSecret, saveSecret } from "../credentials";
import { readSetting, updateSetting, type Db } from "../db";

export type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint?: boolean | undefined;
  destructiveHint?: boolean | undefined;
};

export type McpServer = {
  id: string;
  name: string;
  url: string;
  headerNames: string[];
  allowedTools: string[];
  readOnlyTools: string[];
  slackChannel: boolean;
  enabled: boolean;
  catalog: { tools: McpTool[]; fetchedAt: number } | null;
};

export class McpServerError extends Error {}

const SETTINGS_KEY = "mcp.servers";
const ID = /^[a-z]{2,12}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;

function fail(message: string): never {
  throw new McpServerError(message);
}

const strings = (value: unknown, name: string, max: number): string[] => {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > max ||
    value.some((entry) => typeof entry !== "string" || entry.length > 200)
  )
    fail(`${name} must be a list of at most ${max} names.`);
  return [...new Set(value as string[])];
};

export function checkMcpServerId(id: string): string {
  if (!ID.test(id)) fail("id must be 2 to 12 lowercase letters.");
  return id;
}

export function parseMcpServer(body: Record<string, unknown>): Omit<McpServer, "id" | "catalog"> {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (name === "" || name.length > 80) fail("name must be 1 to 80 characters.");
  let url: URL;
  try {
    url = new URL(typeof body.url === "string" ? body.url : "");
  } catch {
    fail("url must be a URL.");
  }
  if (url.protocol !== "https:") fail("url must use https.");
  if (url.username !== "" || url.password !== "") fail("url must not carry credentials.");
  const headerNames = strings(body.headerNames, "headerNames", 4);
  if (headerNames.length === 0 || headerNames.some((header) => !HEADER_NAME.test(header)))
    fail("headerNames must name 1 to 4 valid headers.");
  const flag = (key: "slackChannel" | "enabled", fallback: boolean) => {
    const value = body[key];
    if (value !== undefined && typeof value !== "boolean") fail(`${key} must be true or false.`);
    return (value as boolean | undefined) ?? fallback;
  };
  return {
    name,
    url: url.href,
    headerNames,
    allowedTools: strings(body.allowedTools, "allowedTools", 64),
    readOnlyTools: strings(body.readOnlyTools, "readOnlyTools", 64),
    slackChannel: flag("slackChannel", false),
    enabled: flag("enabled", true),
  };
}

export function toolReadOnly(tool: McpTool, ticked: boolean): boolean {
  if (tool.readOnlyHint === false || tool.destructiveHint === true) return false;
  return tool.readOnlyHint === true || ticked;
}

export const mcpToolName = (serverId: string, tool: string) =>
  `${serverId}__${tool}`
    .toLowerCase()
    .replace(/[^a-z_]/g, "_")
    .slice(0, 40);

export function checkAllowlist(server: McpServer): void {
  const names = new Map<string, string>();
  for (const name of server.allowedTools) {
    const other = names.get(mcpToolName(server.id, name));
    if (other !== undefined) fail(`${name} and ${other} would share one tool name.`);
    names.set(mcpToolName(server.id, name), name);
    const tool = server.catalog?.tools.find((entry) => entry.name === name);
    if (tool === undefined) fail(`${name} is not in ${server.name}'s tool list.`);
    if (!toolReadOnly(tool, server.readOnlyTools.includes(name)))
      fail(`${name} is not read-only, so it can't be allowed.`);
  }
}

function parseJson(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

const servers = (stored: string | null): McpServer[] => {
  const parsed = parseJson(stored);
  return Array.isArray(parsed) ? (parsed as McpServer[]) : [];
};

export const readMcpServers = async (store: Db) => servers(await readSetting(store, SETTINGS_KEY));

export async function writeMcpServers(store: Db, change: (all: McpServer[]) => McpServer[]) {
  await updateSetting(store, SETTINGS_KEY, (stored) => JSON.stringify(change(servers(stored))));
}

const headerPath = (home: string, id: string) =>
  join(pawsPaths(home).secretsDir, `mcp-server-${checkMcpServerId(id)}`);

export const mcpServerHeaders = {
  read(home: string, id: string): Record<string, string> {
    const parsed = parseJson(readSecretFile(headerPath(home, id)));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, string>) : {};
  },
  async write(home: string, id: string, headers: Record<string, string>): Promise<void> {
    if (Object.keys(headers).length === 0) await removeSecret(headerPath(home, id));
    else await saveSecret(headerPath(home, id), JSON.stringify(headers));
  },
};

export function mergeHeaders(
  stored: Record<string, string>,
  headerNames: readonly string[],
  change: unknown,
): Record<string, string> {
  if (change !== undefined && (typeof change !== "object" || change === null))
    fail("headers must be an object of header name to value.");
  const next: Record<string, string> = {};
  for (const name of headerNames) {
    const value = (change as Record<string, unknown> | undefined)?.[name];
    if (value === undefined) {
      if (stored[name] !== undefined) next[name] = stored[name];
      continue;
    }
    if (typeof value !== "string" || value.length > 8192 || /[\r\n\0]/.test(value))
      fail(`The ${name} header value must be one line of text.`);
    if (value.trim() !== "") next[name] = value.trim();
  }
  return next;
}
