import { journalCaught } from "../../journal";
import type { EarlierFinding } from "../types";
import { renderEarlierFindings } from "./earlier";

/** Agents whose own review command Closeout starts. */
export type ReviewCommandAgent = "codex" | "claude";

export type ReviewCommandRequest = {
  argv: string[];
  /** Candidate checkout at `head`. */
  cwd: string;
};

/** `exitCode` null means the command did not start or was stopped at its timeout. */
export type ReviewCommandResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};

/** Runs one review command. Argv is passed to the process, never through a shell. */
export interface ReviewCommandRunner {
  run(request: ReviewCommandRequest): Promise<ReviewCommandResult>;
}

type ReviewTokenUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
};

export type ReviewCommandUsage = {
  tokens?: ReviewTokenUsage;
  cost?: { amount: number; currency: "USD" };
};

/** Final message, identity and usage read from a review command's JSON events. */
export type ReviewCommandReply = {
  session: string;
  model?: string;
  provider?: string;
  /** Final message. Empty when the events carry none. */
  text: string;
  /** Set when the events report a failed turn. */
  error?: string;
  usage?: ReviewCommandUsage;
};

const PROVIDERS: Record<ReviewCommandAgent, string> = { codex: "openai", claude: "anthropic" };

export function reviewProvider(agent: ReviewCommandAgent): string {
  return PROVIDERS[agent];
}

/** Effort levels Claude's `/code-review` accepts. */
const CLAUDE_REVIEW_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

/** Most findings one Claude `/code-review` reports. */
const CLAUDE_REVIEW_MAX_FINDINGS = 5;

/**
 * The level Claude's `/code-review` runs at: the profile's effort when the command accepts it,
 * otherwise `medium`. The command reuses the last level typed on that runner when none is given.
 */
function claudeReviewLevel(effort: string | undefined): string {
  return effort !== undefined && CLAUDE_REVIEW_LEVELS.has(effort) ? effort : "medium";
}

/** Codex config override for the profile's effort; none when the profile sets no effort. */
function codexEffortArgs(effort: string | undefined): string[] {
  return effort ? ["-c", `model_reasoning_effort=${effort}`] : [];
}

export const REVIEW_COMMAND_RULE =
  "Behaviour the issue asks for is not a defect. Do not raise again a finding the author declined in an earlier round unless the new code changes it.";

export const REVIEW_INSTRUCTIONS_BYTES = 8 * 1024;

const BRIEF_FLOOR_BYTES = 4 * 1024;

const REVIEW_DECISIONS_BYTES = 2 * 1024;

const REVIEW_DECISION_ENTRY_BYTES = 400;

const REVIEW_DECISIONS_RULE =
  "A person already settled these scope and design choices for this issue. Do not report a finding that contradicts them. A finding that asks for something a decision excludes, or defers to another issue, is not a defect at any severity, even when the code still lacks it. Still report concrete bugs within the chosen design.";

function renderReviewDecisions(
  decisions: readonly string[],
  heading: "# Decisions already made" | "## Decisions already made",
  limit = REVIEW_DECISIONS_BYTES,
): string[] {
  const cleaned = decisions
    .map((entry) => clipBytes(entry.replace(/\s+/g, " ").trim(), REVIEW_DECISION_ENTRY_BYTES, "…"))
    .filter((entry) => entry.length > 0);
  if (cleaned.length === 0) return [];
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (let index = cleaned.length - 1; index >= 0; index -= 1) {
    const entry = cleaned[index]!;
    if (seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }
  deduped.reverse();
  const header = [heading, REVIEW_DECISIONS_RULE];
  let remaining = limit - byteLength(header.join("\n"));
  if (remaining <= 0) return [];
  const kept: string[] = [];
  for (let index = deduped.length - 1; index >= 0; index -= 1) {
    const clipped = deduped[index]!;
    const line = `- ${clipped}`;
    const needed = 1 + byteLength(line);
    if (needed <= remaining) {
      kept.push(line);
      remaining -= needed;
      continue;
    }
    if (kept.length === 0) {
      const entryBudget = remaining - byteLength("\n- ");
      if (entryBudget >= byteLength("…")) {
        kept.push(`- ${clipBytes(clipped, entryBudget, "…")}`);
      }
    }
    break;
  }
  if (kept.length === 0) return [];
  kept.reverse();
  return [...header, ...kept];
}

export function reviewBriefWithDecisions(
  brief: string | undefined,
  decisions: readonly string[] | undefined,
): string | undefined {
  const block = renderReviewDecisions(decisions ?? [], "## Decisions already made");
  if (block.length === 0) return brief;
  const text = brief?.trim() ?? "";
  const rendered = block.join("\n");
  if (!text) return rendered;
  return `${rendered}\n\n## Issue context\n${text}`;
}

export function reviewInstructions(input: {
  brief?: string;
  decisions?: readonly string[];
  earlier?: readonly EarlierFinding[];
}): string {
  const brief = input.brief?.trim() ?? "";
  const decisions = renderReviewDecisions(input.decisions ?? [], "# Decisions already made");
  const earlier = input.earlier ?? [];
  const render = (text: string, findings: readonly EarlierFinding[]) =>
    [
      ...(text ? ["# Issue brief", text, ""] : []),
      ...(decisions.length > 0 ? [...decisions, ""] : []),
      "# Review rule",
      REVIEW_COMMAND_RULE,
      ...(findings.length > 0 ? ["", ...renderEarlierFindings(findings)] : []),
    ].join("\n");
  const floor = clipBytes(brief, BRIEF_FLOOR_BYTES);
  let kept = earlier.length;
  while (kept > 0 && byteLength(render(floor, earlier.slice(0, kept))) > REVIEW_INSTRUCTIONS_BYTES)
    kept -= 1;
  const findings = earlier.slice(0, kept);
  const room = REVIEW_INSTRUCTIONS_BYTES - byteLength(render("x", findings)) + 1;
  return render(brief ? clipBytes(brief, Math.max(0, room), "…") : "", findings);
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function clipBytes(text: string, limit: number, suffix = ""): string {
  if (byteLength(text) <= limit) return text;
  const budget = limit - byteLength(suffix);
  if (budget <= 0) return byteLength(suffix) <= limit ? suffix : "";
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += byteLength(char);
    if (used > budget) break;
    end += char.length;
  }
  return `${text.slice(0, end)}${suffix}`;
}

/**
 * The agent's own review of `base..head`.
 * Claude: `/code-review <level> --max-findings 5 <base>..<head>` in a plan-mode print session.
 * Claude's command keeps the last level and cap typed on the runner, so both are always stated.
 * Neither command gets a bypass flag; each runs its own read-only review.
 */
export function reviewArgv(input: {
  agent: ReviewCommandAgent;
  command?: string;
  model: string;
  /** The reviewer profile's effort. */
  effort?: string;
  base: string;
  head: string;
  /** Codex reads the schema from a file. Claude takes it inline. */
  schemaPath: string;
  schema: string;
  instructions?: string;
}): string[] {
  const instructions = input.instructions?.trim() || undefined;
  if (input.agent === "codex") {
    return [
      input.command ?? "codex",
      "exec",
      "review",
      ...(instructions ? [] : ["--base", input.base]),
      "--model",
      input.model,
      ...codexEffortArgs(input.effort),
      "--json",
      ...(instructions ? [codexReviewPrompt(input.base, input.head, instructions)] : []),
    ];
  }
  return [
    input.command ?? "claude",
    "-p",
    "--permission-mode",
    "plan",
    "--model",
    input.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    input.schema,
    ...(instructions ? ["--append-system-prompt", instructions] : []),
    `/code-review ${claudeReviewLevel(input.effort)} --max-findings ${CLAUDE_REVIEW_MAX_FINDINGS} ${input.base}..${input.head}`,
  ];
}

function codexReviewPrompt(base: string, head: string, instructions: string): string {
  return [
    `Review the code changes from base commit ${base} to head commit ${head}. Run \`git diff ${base}..${head}\` to inspect them. Provide prioritized, actionable findings.`,
    "",
    instructions,
  ].join("\n");
}

/**
 * Follow-up in the same review session, for a final message that did not parse.
 * Codex resumes at the profile's effort. Claude's follow-up is a plain prompt, not another
 * `/code-review`: the session's review already ran at the pinned level and cap.
 */
export function reaskArgv(input: {
  agent: ReviewCommandAgent;
  command?: string;
  model: string;
  /** The reviewer profile's effort. */
  effort?: string;
  session: string;
  schemaPath: string;
  schema: string;
  prompt: string;
  instructions?: string;
}): string[] {
  const instructions = input.instructions?.trim() || undefined;
  if (input.agent === "codex") {
    return [
      input.command ?? "codex",
      "exec",
      "resume",
      input.session,
      "--model",
      input.model,
      ...codexEffortArgs(input.effort),
      "--json",
      "--output-schema",
      input.schemaPath,
      input.prompt,
    ];
  }
  return [
    input.command ?? "claude",
    "-p",
    "--resume",
    input.session,
    "--permission-mode",
    "plan",
    "--model",
    input.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    input.schema,
    ...(instructions ? ["--append-system-prompt", instructions] : []),
    input.prompt,
  ];
}

/** Reads the review result from JSON Lines events. */
export function parseReviewEvents(agent: ReviewCommandAgent, stdout: string): ReviewCommandReply {
  const reply: ReviewCommandReply = { session: "", text: "" };
  for (const line of stdout.split("\n")) {
    const event = eventOf(line);
    if (!event) continue;
    const model = stringField(event, "model");
    if (model) reply.model = model;
    const provider = stringField(event, "model_provider") ?? stringField(event, "provider");
    if (provider) reply.provider = provider;
    if (event.type === (agent === "codex" ? "turn.completed" : "result")) {
      const usage = readReviewUsage(agent, event);
      if (usage) reply.usage = usage;
    }
    if (agent === "codex") readCodexEvent(event, reply);
    else readClaudeEvent(event, reply);
  }
  return reply;
}

function readReviewUsage(
  agent: ReviewCommandAgent,
  event: Record<string, unknown>,
): ReviewCommandUsage | undefined {
  const codex = agent === "codex";
  const raw = isRecord(event.usage) ? event.usage : {};
  const input = tokenCount(raw.input_tokens);
  const output = tokenCount(raw.output_tokens);
  const cachedRead = tokenCount(codex ? raw.cached_input_tokens : raw.cache_read_input_tokens);
  const cachedWrite = codex ? undefined : tokenCount(raw.cache_creation_input_tokens);
  const thought = codex ? tokenCount(raw.reasoning_output_tokens) : undefined;
  let uncachedInput = input;
  if (codex)
    uncachedInput =
      input !== undefined && cachedRead !== undefined ? tokenCount(input - cachedRead) : undefined;

  // Codex input already includes cache reads. Claude reports both cache counters separately.
  const total = codex
    ? sumTokenCounts(input, output)
    : sumTokenCounts(input, cachedRead, cachedWrite, output);
  const tokens: ReviewTokenUsage = Object.fromEntries(
    Object.entries({
      inputTokens: uncachedInput,
      outputTokens: output,
      totalTokens: total,
      thoughtTokens: thought,
      cachedReadTokens: cachedRead,
      cachedWriteTokens: cachedWrite,
    }).filter(([, value]) => value !== undefined),
  );
  const amount = event.total_cost_usd;
  const cost =
    !codex && typeof amount === "number" && Number.isFinite(amount) && amount >= 0
      ? { amount, currency: "USD" as const }
      : undefined;
  const hasTokens = Object.keys(tokens).length > 0;
  if (!hasTokens && !cost) return undefined;
  return { ...(hasTokens ? { tokens } : {}), ...(cost ? { cost } : {}) };
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sumTokenCounts(...counts: (number | undefined)[]): number | undefined {
  let total = 0;
  for (const count of counts) {
    if (count === undefined) return undefined;
    total += count;
  }
  return tokenCount(total);
}

function readCodexEvent(event: Record<string, unknown>, reply: ReviewCommandReply): void {
  const type = event.type;
  if (type === "thread.started") {
    reply.session = stringField(event, "thread_id") ?? reply.session;
    return;
  }
  if (type === "item.completed" && isRecord(event.item)) {
    const item = event.item;
    if (item.type === "agent_message" && typeof item.text === "string") reply.text = item.text;
    return;
  }
  if (type === "turn.failed" || type === "error") {
    const error = isRecord(event.error) ? stringField(event.error, "message") : undefined;
    reply.error = error ?? stringField(event, "message") ?? "the review turn failed";
  }
}

function readClaudeEvent(event: Record<string, unknown>, reply: ReviewCommandReply): void {
  const session = stringField(event, "session_id");
  if (session) reply.session = session;
  if (event.type !== "result") return;
  if (event.is_error === true) {
    reply.error = stringField(event, "result") ?? stringField(event, "subtype") ?? "review failed";
    return;
  }
  if (event.structured_output !== undefined && event.structured_output !== null) {
    reply.text = JSON.stringify(event.structured_output);
    return;
  }
  reply.text = stringField(event, "result") ?? "";
}

function eventOf(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const value = JSON.parse(trimmed) as unknown;
    return isRecord(value) ? value : undefined;
  } catch (caughtError1) {
    journalCaught(caughtError1, "command.eventOf.parse", null);
    return undefined;
  }
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const REVIEW_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;

/** Spawns the review command in the candidate checkout. */
export function createReviewCommandRunner(
  options: {
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    /** Stops the command when aborted, as at its timeout. */
    signal?: AbortSignal;
  } = {},
): ReviewCommandRunner {
  const timeoutMs = options.timeoutMs ?? REVIEW_COMMAND_TIMEOUT_MS;
  return {
    async run(request) {
      let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
      try {
        proc = Bun.spawn(request.argv, {
          cwd: request.cwd,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          env: options.env ?? process.env,
        });
      } catch (error) {
        journalCaught(error, "command.createReviewCommandRunner.spawn", null);
        const message = error instanceof Error ? error.message : String(error);
        return { exitCode: null, stdout: "", stderr: message };
      }
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill("SIGKILL");
      }, timeoutMs);
      const stop = () => proc.kill("SIGKILL");
      if (options.signal?.aborted) stop();
      options.signal?.addEventListener("abort", stop, { once: true });
      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return timedOut
          ? { exitCode: null, stdout, stderr, timedOut: true }
          : { exitCode, stdout, stderr };
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", stop);
      }
    },
  };
}

export type FakeReviewCommandRunner = ReviewCommandRunner & {
  calls: ReviewCommandRequest[];
};

/**
 * Returns scripted results in order and records each argv and cwd.
 * `inspect` runs before a result is returned, while the checkout still exists.
 */
export function createFakeReviewCommandRunner(
  results: ReviewCommandResult[],
  inspect?: (request: ReviewCommandRequest) => void | Promise<void>,
): FakeReviewCommandRunner {
  const calls: ReviewCommandRequest[] = [];
  return {
    calls,
    async run(request) {
      calls.push({ argv: [...request.argv], cwd: request.cwd });
      await inspect?.(request);
      const result = results[calls.length - 1];
      if (!result) throw new Error("no scripted review command result");
      return result;
    },
  };
}
