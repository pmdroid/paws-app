import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "smol-toml";

export type CodexHook = Readonly<{
  type: "command";
  command: string;
  timeout: number;
  async?: boolean;
  statusMessage?: string;
  onFailure?: string;
  includeWorkspaceRoots?: true;
  additionalContextLimit?: number;
}>;
type CodexHookGroup = Readonly<{ matcher?: string; hooks: CodexHook[] }>;
export type CodexHooks = Record<string, CodexHookGroup[]>;

const MATCHED_EVENTS = [
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "PreCompact",
  "PostCompact",
];
const EVENTS = [
  ...MATCHED_EVENTS,
  "PreModelRequest",
  "PostModelRequest",
  "UserPromptSubmit",
  "Stop",
  "Interrupt",
];
const CONTEXT_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "SessionStart",
  "UserPromptSubmit",
  "SubagentStart",
];
const SHORT_EVENTS = ["SessionEnd", "Interrupt"];
const DEFAULT_CONTEXT_LIMIT = 2500;

/* Security: Reads only the hooks. Codex loads them itself only from a repository it trusts, and then takes the approval, sandbox, model and MCP settings in its `config.toml` too. */
export async function readRepositoryHooks(checkout: string): Promise<CodexHooks> {
  const folder = join(checkout, ".codex");
  const sources = await Promise.all([
    readHooks(join(folder, "hooks.json"), JSON.parse),
    readHooks(join(folder, "config.toml"), parse),
  ]);
  const hooks: CodexHooks = {};
  for (const event of EVENTS) {
    const groups = sources.flatMap((source) =>
      list(source[event]).flatMap((group) => readGroup(event, group)),
    );
    if (groups.length > 0) hooks[event] = groups;
  }
  return hooks;
}

/* Why: Codex runs a hook only when its settings hold this fingerprint, under the place of the hook in its file. */
export function codexHookTrust(path: string, hooks: CodexHooks): { key: string; hash: string }[] {
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((group, groupIndex) =>
      group.hooks.map((hook, index) => ({
        key: `${path}:${eventLabel(event)}:${groupIndex}:${index}`,
        hash: codexHookHash(event, hook, group.matcher),
      })),
    ),
  );
}

export function codexHookHash(event: string, hook: CodexHook, matcher?: string): string {
  const body = {
    event_name: eventLabel(event),
    ...(matcher === undefined ? {} : { matcher }),
    hooks: [{ async: false, ...hook }],
  };
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(sorted(body)))
    .digest("hex")}`;
}

async function readHooks(path: string, read: (text: string) => unknown) {
  try {
    return record(record(read(await readFile(path, "utf8"))).hooks);
  } catch {
    // Why: Most repositories have no such file, and Codex too skips one it can't read.
    return {};
  }
}

function readGroup(event: string, value: unknown): CodexHookGroup[] {
  const group = record(value);
  const matcher = group.matcher ?? undefined;
  if (matcher !== undefined && !isText(matcher)) return [];
  const hooks = list(group.hooks).flatMap((hook) => readHook(event, record(hook)));
  if (hooks.length === 0) return [];
  return [matcher !== undefined && MATCHED_EVENTS.includes(event) ? { matcher, hooks } : { hooks }];
}

/* Security: One value of the wrong type makes Codex drop the whole file, and Closeout's hook with it. So a hook with such a value is left out. */
function readHook(event: string, hook: Record<string, unknown>): CodexHook[] {
  const { type, command, async = false, includeWorkspaceRoots = false } = hook;
  const timeout = hook.timeout ?? undefined;
  const statusMessage = hook.statusMessage ?? undefined;
  const onFailure = hook.onFailure ?? undefined;
  const limit = hook.additionalContextLimit ?? undefined;
  if (
    type !== "command" ||
    !isText(command) ||
    !command.trim() ||
    typeof async !== "boolean" ||
    typeof includeWorkspaceRoots !== "boolean" ||
    (timeout !== undefined && !isCount(timeout)) ||
    (statusMessage !== undefined && !isText(statusMessage)) ||
    (onFailure !== undefined && onFailure !== "continue" && onFailure !== "block") ||
    (limit !== undefined && !isCount(limit))
  )
    return [];
  const keepsLimit =
    limit !== undefined && limit !== DEFAULT_CONTEXT_LIMIT && CONTEXT_EVENTS.includes(event);
  return [
    {
      type,
      command,
      timeout: SHORT_EVENTS.includes(event)
        ? Math.min(Math.max(timeout ?? 1, 1), 3)
        : Math.max(timeout ?? 600, 1),
      async,
      ...(statusMessage === undefined ? {} : { statusMessage }),
      ...(onFailure === undefined ? {} : { onFailure }),
      ...(includeWorkspaceRoots ? { includeWorkspaceRoots } : {}),
      ...(keepsLimit ? { additionalContextLimit: limit } : {}),
    },
  ];
}

const eventLabel = (event: string) => event.replace(/\B[A-Z]/g, "_$&").toLowerCase();

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/* Security: JSON can hold half a character, which Codex refuses together with the rest of the file. */
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.isWellFormed();

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => [key, sorted(item)]),
  );
}
