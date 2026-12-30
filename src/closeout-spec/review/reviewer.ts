import { AgentExitUnconfirmed } from "../../process";
import { journalCaught } from "../../journal";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcceptanceSnapshot } from "../../core";
import type { Finding, IssueMatch, ReviewProducer } from "../types";
import {
  parseReviewEvents,
  type ReviewAgent,
  type ReviewCommandReply,
  type ReviewCommandRunner,
  type ReviewCommandUsage,
} from "./command";
import {
  convertPrompt,
  findingsJsonSchema,
  parseFindings,
  reaskPrompt,
  uncheckedMatch,
} from "./findings";

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export type ReviewCommandOptions = {
  agent: ReviewAgent;
  model: string;
  effort?: string;
  command?: string;
  base: string;
  head: string;
  cwd: string;
  instructions?: string;
  acceptance?: AcceptanceSnapshot;
  refresh?(): void;
  redact?(text: string): string;
};

export type ReviewCommandOutcome = { usage?: ReviewCommandUsage } & (
  | { ok: true; producer: ReviewProducer; findings: Finding[]; issueMatch?: IssueMatch }
  | { ok: false; producer: ReviewProducer; reason: string }
);

export async function runReviewCommand(
  runner: ReviewCommandRunner,
  options: ReviewCommandOptions,
): Promise<ReviewCommandOutcome> {
  const blank = blankProducer(options);
  let schemaDir: string;
  let unconfirmed = false;
  try {
    assertCommit(options.base, "base");
    assertCommit(options.head, "head");
    schemaDir = await mkdtemp(join(tmpdir(), "paws-review-schema-"));
  } catch (error) {
    journalCaught(error, "reviewer.runReviewCommand.prepare", null);
    return { ok: false, producer: blank, reason: messageOf(error) };
  }
  try {
    const schema = JSON.stringify(findingsJsonSchema(!!options.acceptance));
    const schemaPath = join(schemaDir, "findings.schema.json");
    await writeFile(schemaPath, schema);
    return await runCommand({ runner, options, schemaPath, schema });
  } catch (error) {
    if (error instanceof AgentExitUnconfirmed) {
      unconfirmed = true;
      throw error;
    }
    journalCaught(error, "reviewer.runReviewCommand.run", null);
    return { ok: false, producer: blank, reason: messageOf(error) };
  } finally {
    await rm(schemaDir, { recursive: true, force: true }).catch((error) => {
      // Security: A cleanup failure must not mask the command still holding the account.
      if (!unconfirmed) throw error;
    });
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
    options.agent.review.start({
      ...command,
      model: options.model,
      base: options.base,
      head: options.head,
      schemaPath: input.schemaPath,
      schema: input.schema,
    }),
  );
  if (!first.ok) return first;
  const firstParsed = parseFindings(first.reply.text, options.acceptance);
  if (firstParsed.ok && (!options.acceptance || firstParsed.issueMatch || !first.reply.session))
    return verdict(options, first, firstParsed.findings, firstParsed.issueMatch);
  const reason = firstParsed.ok ? "The issue match was incomplete." : firstParsed.reason;
  if (!first.reply.session) {
    return {
      ok: false,
      ...first.receipt,
      reason: `${reason}; the review command reported no session to re-ask`,
    };
  }
  const second = await invoke(
    input,
    options.agent.review.askAgain({
      ...command,
      model: options.model,
      session: first.reply.session,
      schemaPath: input.schemaPath,
      schema: input.schema,
      prompt:
        options.agent.review.secondQuestion === "convert"
          ? convertPrompt(!!options.acceptance)
          : reaskPrompt(reason, !!options.acceptance),
    }),
    first.reply,
  );
  if (!second.ok) return second;
  const secondParsed = parseFindings(second.reply.text, options.acceptance);
  if (!secondParsed.ok) {
    if (firstParsed.ok) return verdict(options, second, firstParsed.findings);
    return { ok: false, ...second.receipt, reason: secondParsed.reason };
  }
  return verdict(
    options,
    second,
    firstParsed.ok ? firstParsed.findings : secondParsed.findings,
    secondParsed.issueMatch,
  );
}

function verdict(
  options: ReviewCommandOptions,
  result: Extract<Invocation, { ok: true }>,
  findings: Finding[],
  issueMatch?: IssueMatch,
): ReviewCommandOutcome {
  if (result.reply.inspectionFailed && findings.length === 0)
    return {
      ok: false,
      ...result.receipt,
      reason: `${options.agent.label} inspection failed. No successful retry or patch was recorded.`,
    };
  return {
    ok: true,
    ...result.receipt,
    findings,
    ...(options.acceptance ? { issueMatch: issueMatch ?? uncheckedMatch(options.acceptance) } : {}),
  };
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
  input.options.refresh?.();
  const clean = input.options.redact ?? ((text: string) => text);
  const parsed = parseReviewEvents(input.options.agent.review, result.stdout);
  if (clean(parsed.session) !== parsed.session) parsed.session = "";
  if (parsed.error) parsed.error = clean(parsed.error);
  const reply: ReviewCommandReply = {
    ...parsed,
    ...(earlier?.inspectionFailed ? { inspectionFailed: true } : {}),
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
    const detail = reply.error ?? lastLine(clean(result.stderr)) ?? lastLine(clean(result.stdout));
    const status = result.exitCode === null ? "did not start" : `exited ${result.exitCode}`;
    return {
      ok: false,
      ...receipt,
      reason: detail ? `${name} ${status}: ${detail}` : `${name} ${status}`,
    };
  }
  if (reply.error) return { ok: false, ...receipt, reason: `${name} failed: ${reply.error}` };
  if (!reply.finished)
    return { ok: false, ...receipt, reason: `${name} ended before its review was complete` };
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
  options: { agent: ReviewAgent; model: string },
): ReviewProducer {
  return {
    session: reply.session,
    model: reply.model ?? options.model,
    provider: reply.provider ?? options.agent.maker,
  };
}

function blankProducer(options: { agent: ReviewAgent; model: string }): ReviewProducer {
  return { session: "", model: options.model, provider: options.agent.maker };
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
