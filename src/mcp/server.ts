import {
  createMcpHandler,
  McpServer,
  type AuthInfo,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";
import {
  GetCapacityInput,
  GetCapacityOutput,
  GetWorkChecksInput,
  GetWorkChecksOutput,
  GetWorkEventsInput,
  GetWorkEventsOutput,
  GetWorkInput,
  GetWorkOutput,
  ListWorkInput,
  ListWorkOutput,
  RUNTIME_LIMITS,
  RUNTIME_READ_SCOPE,
  StopWorkInput,
  WORK_CONTROL_SCOPE,
  WORK_CONTROL_TOOLS,
  WorkControlInput,
  WorkControlOutput,
  type GetCapacityResult,
  type GetWorkChecksResult,
  type GetWorkEventsResult,
  type ListWorkResult,
  type RuntimeErrorCode,
  type RuntimeReadScope,
  type WorkControl,
  type WorkControlErrorCode,
  type WorkControlReceipt,
  type WorkControlToolName,
  type WorkSummary,
} from "./contract";
import {
  checksOf,
  combinedEvidence,
  detailOf,
  eventsOf,
  repositoryOf,
  summaryOf,
  waitOf,
} from "./projection";
import type { RuntimeReader, WorkFacts } from "./reader";

const SERVER_INFO = { name: "paws", version: "1" } as const;
const FINISHED = new Set(["merged", "completed", "stopped"]);
const FINISHED_WINDOW_MS = 24 * 60 * 60_000;

/** Read-only, idempotent, and closed-world: nothing here changes Paws or reaches outside it. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export interface RuntimeServerOptions {
  reader: RuntimeReader;
  control?: WorkControl;
  now?: () => Date;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

function ok(output: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output };
}

function fail(code: RuntimeErrorCode, message: string): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify({ code, message }) }], isError: true };
}

const NOT_FOUND = "No work item with that id is visible to this connection.";

function bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Opaque page cursors: an offset, bound to the tool that issued it. */
export function encodeCursor(tool: string, offset: number): string {
  return Buffer.from(JSON.stringify({ t: tool, o: offset })).toString("base64url");
}

export function decodeCursor(tool: string, cursor: string | undefined): number | null {
  if (cursor === undefined) return 0;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (typeof value !== "object" || value === null) return null;
    const { t, o } = value as { t?: unknown; o?: unknown };
    if (t !== tool || typeof o !== "number" || !Number.isSafeInteger(o) || o < 0) return null;
    return o;
  } catch {
    return null;
  }
}

function finishedAt(item: WorkFacts): number | null {
  const at = item.finishedAt ?? item.pr?.mergedAt ?? item.stateTimes?.until;
  if (at === undefined) return null;
  const time = Date.parse(at);
  return Number.isFinite(time) ? time : null;
}

function selectWork(
  items: readonly WorkFacts[],
  input: { state: "open" | "finished" | "all"; repository?: string | undefined },
  now: number,
): WorkFacts[] {
  const repository = input.repository?.toLowerCase();
  return items.filter((item) => {
    if (repository !== undefined && repositoryOf(item) !== repository) return false;
    const finished = FINISHED.has(item.state);
    if (input.state === "open") return !finished;
    if (!finished) return input.state === "all";
    const at = finishedAt(item);
    return input.state === "all" || (at !== null && now - at <= FINISHED_WINDOW_MS);
  });
}

/** Drop trailing items until the page fits the byte budget. */
function fitPage<T>(build: (items: T[]) => Record<string, unknown>, items: T[]) {
  let kept = items;
  let output = build(kept);
  while (kept.length > 0 && bytes(output) > RUNTIME_LIMITS.maxResultBytes) {
    kept = kept.slice(0, -1);
    output = build(kept);
  }
  return { output, kept: kept.length };
}

/**
 * The runtime MCP server for one request, bound to the scope that request was authorized for.
 * Tools see only that scope; no argument widens it.
 */
export function createRuntimeMcpServer(
  scope: RuntimeReadScope,
  options: RuntimeServerOptions,
): McpServer {
  const { reader } = options;
  const clock = options.now ?? (() => new Date());
  const server = new McpServer(SERVER_INFO, {
    instructions: options.control
      ? "View of the Paws work you can see: what is queued, executing, waiting or finished, why, and with what evidence. pause_work, resume_work and stop_work ask to change work you started; a person approves each request unless they pre-approved it."
      : "Read-only view of the Paws work you can see: what is queued, executing, waiting or finished, why, and with what evidence. Nothing here starts, stops or changes work.",
  });

  server.registerTool(
    "list_work",
    {
      title: "List work",
      description:
        "Work items you can see, newest state first, with engine state, proven execution and why each waits.",
      inputSchema: ListWorkInput,
      outputSchema: ListWorkOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      const offset = decodeCursor("list_work", input.cursor);
      if (offset === null) return fail("invalid_cursor", "The cursor is not one this tool issued.");
      const now = clock().getTime();
      const { generatedAt, items } = await reader.listWork(scope);
      const selected = selectWork(items, input, now);
      const limit = input.limit ?? RUNTIME_LIMITS.defaultPageItems;
      const page = selected.slice(offset, offset + limit).map((item) => summaryOf(item, now));
      const build = (kept: WorkSummary[]): ListWorkResult => {
        const end = offset + kept.length;
        return {
          generatedAt,
          evidence: combinedEvidence(kept, now),
          items: kept,
          nextCursor: end < selected.length ? encodeCursor("list_work", end) : null,
          truncated: kept.length < page.length,
        };
      };
      const { output } = fitPage(build, page);
      return ok(output);
    },
  );

  server.registerTool(
    "get_work",
    {
      title: "Get work",
      description:
        "One work item: intake, engine state, proven execution, wait, attempt, head and Closeout decision.",
      inputSchema: GetWorkInput,
      outputSchema: GetWorkOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      const detail = await reader.getWork(scope, input.id);
      if (detail === null) return fail("not_found", NOT_FOUND);
      const now = clock().getTime();
      const work = detailOf(detail, now);
      const output = {
        generatedAt: new Date(now).toISOString(),
        evidence: work.execution.evidence,
        work,
      };
      if (bytes(output) > RUNTIME_LIMITS.maxResultBytes) {
        return fail("too_large", "The work item is larger than one result allows.");
      }
      return ok(output);
    },
  );

  server.registerTool(
    "get_work_events",
    {
      title: "Get work events",
      description: "A work item's state changes, restarts, questions and CI re-runs, newest first.",
      inputSchema: GetWorkEventsInput,
      outputSchema: GetWorkEventsOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      const offset = decodeCursor(`get_work_events:${input.id}`, input.cursor);
      if (offset === null) return fail("invalid_cursor", "The cursor is not one this tool issued.");
      const detail = await reader.getWork(scope, input.id);
      if (detail === null) return fail("not_found", NOT_FOUND);
      const now = clock().getTime();
      const item = detail.issue;
      const limit = input.limit ?? RUNTIME_LIMITS.defaultEvents;
      const page = eventsOf(item, offset, limit);
      const summary = summaryOf(item, now);
      const build = (events: GetWorkEventsResult["events"]): GetWorkEventsResult => {
        const end = offset + events.length;
        const more = events.length < page.events.length || page.next !== null;
        return {
          generatedAt: new Date(now).toISOString(),
          evidence:
            item.timeline === undefined
              ? { state: "unknown", observedAt: null, missing: ["events"] }
              : { state: "fresh", observedAt: new Date(now).toISOString() },
          id: item.id,
          attempt: summary.attempt,
          events,
          nextCursor: more ? encodeCursor(`get_work_events:${input.id}`, end) : null,
          truncated: events.length < page.events.length,
        };
      };
      return ok(fitPage(build, page.events).output);
    },
  );

  server.registerTool(
    "get_work_checks",
    {
      title: "Get work checks",
      description:
        "Closeout's checks for each attempt at its head, and GitHub's required CI, kept apart.",
      inputSchema: GetWorkChecksInput,
      outputSchema: GetWorkChecksOutput,
      annotations: READ_ONLY,
    },
    async (input) => {
      const detail = await reader.getWork(scope, input.id);
      if (detail === null) return fail("not_found", NOT_FOUND);
      const now = clock().toISOString();
      const checks = checksOf(detail, input.attempt);
      if (!checks.found) return fail("not_found", "No Closeout attempt with that number.");
      const output: GetWorkChecksResult = {
        generatedAt: now,
        evidence:
          checks.attempts.length === 0
            ? { state: "unknown", observedAt: null, missing: ["closeout"] }
            : { state: "fresh", observedAt: now },
        id: detail.issue.id,
        head: checks.head,
        ci: checks.ci,
        attempts: checks.attempts,
      };
      if (bytes(output) > RUNTIME_LIMITS.maxResultBytes) {
        return fail("too_large", "Ask for one attempt at a time.");
      }
      return ok(output);
    },
  );

  server.registerTool(
    "get_capacity",
    {
      title: "Get capacity",
      description:
        "Runner slots, online runners and agent account limits your work can use, as totals only, and how much of your work waits for them.",
      inputSchema: GetCapacityInput,
      outputSchema: GetCapacityOutput,
      annotations: READ_ONLY,
    },
    async () => {
      const now = clock();
      const [facts, work] = await Promise.all([reader.capacity(scope), reader.listWork(scope)]);
      const waiting = { slot: 0, quota: 0, runner: 0 };
      for (const item of work.items) {
        const kind = waitOf(item)?.kind;
        if (kind === "slot" || kind === "quota" || kind === "runner") waiting[kind] += 1;
      }
      const missing = [
        ...(facts.slots === null ? ["slots"] : []),
        ...(facts.runners === null ? ["runners"] : []),
      ];
      const output: GetCapacityResult = {
        generatedAt: now.toISOString(),
        evidence:
          facts.observedAt === null
            ? { state: "unknown", observedAt: null, missing: ["capacity"] }
            : missing.length > 0
              ? { state: "partial", observedAt: facts.observedAt, missing }
              : { state: "fresh", observedAt: facts.observedAt },
        slots: facts.slots,
        runners: facts.runners,
        accounts: facts.accounts.slice(0, 20),
        waiting,
      };
      return ok(output);
    },
  );

  if (options.control) registerControlTools(server, scope, options.control);

  return server;
}

const CONTROL_MESSAGES: Record<WorkControlErrorCode, string> = {
  not_found: NOT_FOUND,
  version_conflict: "The work changed since you read it. Read it again with get_work.",
  not_available: "That action isn't available in the work's current state.",
  confirm_required: "stop_work ends the work for good. Send confirm: true to ask for it.",
  insufficient_scope:
    "This connection can't pause, resume or stop work. Connect again and allow it.",
  unavailable: "Paws can't change work right now. Try again with a new idempotency key.",
};

function controlFail(code: WorkControlErrorCode, receiptId: string | null): ToolResult {
  const body = { code, message: CONTROL_MESSAGES[code], receiptId };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

function answer(receipt: WorkControlReceipt): ToolResult {
  const code = receipt.reason as WorkControlErrorCode | null;
  if (receipt.status === "refused" && code !== null && code in CONTROL_MESSAGES)
    return controlFail(code, receipt.receiptId);
  return ok({ receipt });
}

const CONTROL_DESCRIPTIONS: Record<WorkControlToolName, string> = {
  pause_work:
    "Ask to pause running work you started. The answer is a receipt: requested until a person approves it in Paws, then applied, queued or refused. Call again with the same idempotency_key to read the receipt.",
  resume_work:
    "Ask to resume paused work you started. The answer is a receipt: requested until a person approves it in Paws, then applied, queued or refused. Call again with the same idempotency_key to read the receipt.",
  stop_work:
    "Ask to stop work you started. Stop ends the work for good and may close its pull request. Needs confirm: true. The answer is a receipt: requested until a person approves it in Paws, then applied, queued or refused.",
};

function registerControlTools(server: McpServer, scope: RuntimeReadScope, control: WorkControl) {
  const call = async (
    tool: WorkControlToolName,
    input: {
      work_id: string;
      expected_version: number;
      idempotency_key: string;
      confirm?: unknown;
    },
  ) => {
    if (!scope.scopes?.includes(WORK_CONTROL_SCOPE)) return controlFail("insufficient_scope", null);
    if (tool === "stop_work" && input.confirm !== true)
      return controlFail("confirm_required", null);
    const receipt = await control.request(scope, {
      action: WORK_CONTROL_TOOLS[tool],
      workId: input.work_id,
      expectedVersion: input.expected_version,
      idempotencyKey: input.idempotency_key,
    });
    return answer(receipt);
  };
  for (const tool of Object.keys(WORK_CONTROL_TOOLS) as WorkControlToolName[])
    server.registerTool(
      tool,
      {
        title:
          tool === "pause_work"
            ? "Pause work"
            : tool === "resume_work"
              ? "Resume work"
              : "Stop work",
        description: CONTROL_DESCRIPTIONS[tool],
        inputSchema: tool === "stop_work" ? StopWorkInput : WorkControlInput,
        outputSchema: WorkControlOutput,
        annotations: {
          readOnlyHint: false,
          destructiveHint: tool === "stop_work",
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input) => call(tool, input),
    );
}

/** Key in `AuthInfo.extra` under which the HTTP layer passes the authorized scope. */
export const RUNTIME_SCOPE_KEY = "pawsRuntimeScope";

export function runtimeAuthInfo(scope: RuntimeReadScope, expiresAt: Date): AuthInfo {
  return {
    token: "",
    clientId: scope.clientId,
    scopes: [...(scope.scopes ?? [RUNTIME_READ_SCOPE])],
    expiresAt: Math.floor(expiresAt.getTime() / 1000),
    extra: { [RUNTIME_SCOPE_KEY]: scope },
  };
}

function scopeFrom(authInfo: AuthInfo | undefined): RuntimeReadScope | null {
  const value = authInfo?.extra?.[RUNTIME_SCOPE_KEY];
  if (typeof value !== "object" || value === null) return null;
  return value as RuntimeReadScope;
}

/**
 * The `/mcp` request handler. It serves the current protocol per request and keeps a stateless
 * fallback for clients that still open with `initialize`. The caller authenticates and
 * authorizes first and passes the scope through `runtimeAuthInfo`; a request without one gets
 * no tools.
 */
export function createRuntimeMcpHandler(options: RuntimeServerOptions): McpHttpHandler {
  return createMcpHandler(
    (context) => {
      const scope = scopeFrom(context.authInfo);
      if (scope === null) return new McpServer(SERVER_INFO);
      return createRuntimeMcpServer(scope, options);
    },
    { legacy: "stateless", maxRequestBodySize: 64 * 1024 },
  );
}
