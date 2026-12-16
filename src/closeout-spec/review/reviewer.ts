import { journalCaught } from "../../journal";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding, ReviewProducer } from "../types";
import {
  parseReviewEvents,
  reaskArgv,
  reviewArgv,
  reviewProvider,
  type ReviewCommandAgent,
  type ReviewCommandReply,
  type ReviewCommandRunner,
  type ReviewCommandUsage,
} from "./command";
import { codexFormatPrompt, findingsJsonSchema, parseFindings, reaskPrompt } from "./findings";

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export type ReviewCommandOptions = {
  agent: ReviewCommandAgent;
  model: string;
  /** The reviewer profile's effort, passed to the review command. */
  effort?: string;
  /** Executable to start. Defaults to `codex` or `claude`. */
  command?: string;
  base: string;
  head: string;
  /** Checkout at `head`. */
  cwd: string;
  instructions?: string;
};

/** Findings from the review command, or why it produced none. Either way, who produced them. */
export type ReviewCommandOutcome = { usage?: ReviewCommandUsage } & (
  | { ok: true; producer: ReviewProducer; findings: Finding[] }
  | { ok: false; producer: ReviewProducer; reason: string }
);

/**
 * Runs the agent's review command of `base..head` in `cwd` and parses its findings.
 * A final message that does not parse gets one re-ask in the same review session.
 * The findings schema is written to a temporary file outside the checkout.
 */
export async function runReviewCommand(
  runner: ReviewCommandRunner,
  options: ReviewCommandOptions,
): Promise<ReviewCommandOutcome> {
  const blank = blankProducer(options);
  let schemaDir: string;
  try {
    assertCommit(options.base, "base");
    assertCommit(options.head, "head");
    schemaDir = await mkdtemp(join(tmpdir(), "paws-review-schema-"));
  } catch (error) {
    journalCaught(error, "reviewer.runReviewCommand.prepare", null);
    return { ok: false, producer: blank, reason: messageOf(error) };
  }
  try {
    const schema = JSON.stringify(findingsJsonSchema());
    const schemaPath = join(schemaDir, "findings.schema.json");
    await writeFile(schemaPath, schema);
    return await runCommand({ runner, options, schemaPath, schema });
  } catch (error) {
    journalCaught(error, "reviewer.runReviewCommand.run", null);
    return { ok: false, producer: blank, reason: messageOf(error) };
  } finally {
    await rm(schemaDir, { recursive: true, force: true });
  }
}

type CommandInput = {
  runner: ReviewCommandRunner;
  options: ReviewCommandOptions;
  schemaPath: string;
  schema: string;
};

async function runCommand(input: CommandInput): Promise<ReviewCommandOutcome> {
  const { options } = input;
  const command = {
    ...(options.command !== undefined ? { command: options.command } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
  };
  const first = await invoke(
    input,
    reviewArgv({
      agent: options.agent,
      ...command,
      model: options.model,
      base: options.base,
      head: options.head,
      schemaPath: input.schemaPath,
      schema: input.schema,
    }),
  );
  if (!first.ok) return first;
  const firstParsed = parseFindings(first.reply.text);
  if (firstParsed.ok) return { ok: true, ...first.receipt, findings: firstParsed.findings };
  if (!first.reply.session) {
    return {
      ok: false,
      ...first.receipt,
      reason: `${firstParsed.reason}; the review command reported no session to re-ask`,
    };
  }
  const second = await invoke(
    input,
    reaskArgv({
      agent: options.agent,
      ...command,
      model: options.model,
      session: first.reply.session,
      schemaPath: input.schemaPath,
      schema: input.schema,
      prompt: options.agent === "codex" ? codexFormatPrompt() : reaskPrompt(firstParsed.reason),
    }),
    first.reply,
  );
  if (!second.ok) return second;
  const secondParsed = parseFindings(second.reply.text);
  if (!secondParsed.ok) return { ok: false, ...second.receipt, reason: secondParsed.reason };
  return { ok: true, ...second.receipt, findings: secondParsed.findings };
}

type ReviewReceipt = { producer: ReviewProducer; usage?: ReviewCommandUsage };
type Invocation =
  | { ok: true; reply: ReviewCommandReply; receipt: ReviewReceipt }
  | ({ ok: false; reason: string } & ReviewReceipt);

async function invoke(
  input: CommandInput,
  argv: string[],
  earlier?: ReviewCommandReply,
): Promise<Invocation> {
  const result = await input.runner.run({ argv, cwd: input.options.cwd });
  const parsed = parseReviewEvents(input.options.agent, result.stdout);
  const reply: ReviewCommandReply = {
    ...parsed,
    session: parsed.session || earlier?.session || "",
    ...(parsed.model ? {} : earlier?.model ? { model: earlier.model } : {}),
    ...(parsed.provider ? {} : earlier?.provider ? { provider: earlier.provider } : {}),
  };
  const usage = earlier ? sumReviewUsage(earlier.usage, parsed.usage) : parsed.usage;
  const receipt: ReviewReceipt = {
    producer: producerOf(reply, input.options),
    ...(usage ? { usage } : {}),
  };
  const name = argv.slice(0, 3).join(" ");
  if (result.timedOut) return { ok: false, ...receipt, reason: `${name} timed out` };
  if (result.exitCode !== 0) {
    const detail = reply.error ?? lastLine(result.stderr) ?? lastLine(result.stdout);
    const status = result.exitCode === null ? "did not start" : `exited ${result.exitCode}`;
    return {
      ok: false,
      ...receipt,
      reason: detail ? `${name} ${status}: ${detail}` : `${name} ${status}`,
    };
  }
  if (reply.error) return { ok: false, ...receipt, reason: `${name} failed: ${reply.error}` };
  return { ok: true, reply, receipt };
}

function sumReviewUsage(
  first: ReviewCommandUsage | undefined,
  second: ReviewCommandUsage | undefined,
): ReviewCommandUsage | undefined {
  if (!first || !second) return undefined;
  const tokens: NonNullable<ReviewCommandUsage["tokens"]> = {};
  if (first.tokens && second.tokens) {
    for (const key of Object.keys(first.tokens) as (keyof typeof tokens)[]) {
      const before = first.tokens[key];
      const after = second.tokens[key];
      if (before !== undefined && after !== undefined) tokens[key] = before + after;
    }
  }
  const cost =
    first.cost && second.cost
      ? { amount: first.cost.amount + second.cost.amount, currency: first.cost.currency }
      : undefined;
  const hasTokens = Object.keys(tokens).length > 0;
  if (!hasTokens && !cost) return undefined;
  return { ...(hasTokens ? { tokens } : {}), ...(cost ? { cost } : {}) };
}

function producerOf(
  reply: ReviewCommandReply,
  options: { agent: ReviewCommandAgent; model: string },
): ReviewProducer {
  return {
    session: reply.session,
    model: reply.model ?? options.model,
    provider: reply.provider ?? reviewProvider(options.agent),
  };
}

function blankProducer(options: { agent: ReviewCommandAgent; model: string }): ReviewProducer {
  return { session: "", model: options.model, provider: reviewProvider(options.agent) };
}

function lastLine(text: string): string | undefined {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.at(-1)?.slice(0, 500);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertCommit(value: string, label: string): void {
  if (!SHA.test(value)) throw new Error(`${label} is not a commit id`);
}
