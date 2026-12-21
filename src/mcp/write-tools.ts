import type { McpServer, ScopeChallengeHandler } from "@modelcontextprotocol/server";
import type { Db } from "../db";
import { addMcpWork } from "./add-work";
import {
  AddWorkInput,
  AddWorkOutput,
  RUNTIME_READ_SCOPE,
  StartWorkInput,
  StartWorkOutput,
  WORK_WRITE_SCOPE,
  WRITE_ERRORS,
  type RuntimeReadScope,
  type WriteToolName,
} from "./contract";
import { startMcpWork } from "./start-work";
import { auditMcpWriteSteps, type WriteOptions, type WriteOutcome } from "./write";

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function answer<T extends Record<string, unknown>>(outcome: WriteOutcome<T>): ToolResult {
  if (outcome.ok)
    return {
      content: [{ type: "text", text: JSON.stringify(outcome.output) }],
      structuredContent: outcome.output,
    };
  const error = { code: outcome.code, message: WRITE_ERRORS[outcome.code] };
  return { content: [{ type: "text", text: JSON.stringify(error) }], isError: true };
}

/** Writes change Paws state but reach nothing outside it. A repeated key returns the same item. */
const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export interface WriteToolOptions {
  store: Db;
  origin?: () => string | null;
  now?: () => Date;
}

/**
 * Register the write tools. Every connection that can read sees them in `tools/list`, as it sees
 * the read tools; a call from a connection without the write scope gets the SDK's HTTP 403
 * `insufficient_scope` challenge, so the client can ask its member to consent again. The refusal
 * is audited before the challenge goes out.
 */
export function registerWriteTools(
  server: McpServer,
  scope: RuntimeReadScope,
  options: WriteToolOptions,
): void {
  const { store } = options;
  const clock = () => (options.now ?? (() => new Date()))().getTime();
  const writeOptions = (): WriteOptions => ({ origin: options.origin?.() ?? null, now: clock() });
  const challenge =
    (tool: WriteToolName): ScopeChallengeHandler =>
    async ({ authInfo }) => {
      if (authInfo?.scopes.includes(WORK_WRITE_SCOPE)) return undefined;
      await store.run((q) =>
        auditMcpWriteSteps(q, scope, {
          tool,
          itemId: null,
          error: "insufficient_scope",
          now: clock(),
        }),
      );
      return {
        scopes: [RUNTIME_READ_SCOPE, WORK_WRITE_SCOPE],
        errorDescription: "This connection can't add or start work.",
      };
    };

  server.registerTool(
    "add_work",
    {
      title: "Add work",
      description:
        "Add a work item to Paws. It does not start: added work waits as proposed until a person starts it in the dashboard. Read its state with get_work.",
      inputSchema: AddWorkInput,
      outputSchema: AddWorkOutput,
      annotations: WRITE,
      scopeChallenge: challenge("add_work"),
    },
    async (input) => answer(await addMcpWork(store, scope, input, writeOptions())),
  );

  server.registerTool(
    "start_work",
    {
      title: "Start work",
      description:
        "Ask Paws to start a work item that add_work added. A person approves the start in the dashboard, unless they approved starts for that repository in advance. Read its state with get_work.",
      inputSchema: StartWorkInput,
      outputSchema: StartWorkOutput,
      annotations: WRITE,
      scopeChallenge: challenge("start_work"),
    },
    async (input) => answer(await startMcpWork(store, scope, input, writeOptions())),
  );
}
