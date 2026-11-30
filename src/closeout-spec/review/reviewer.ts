import { journalCaught } from "../../journal";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Artifact,
  CandidateIdentity,
  Finding,
  ProducerIdentity,
  ReviewProducer,
  ReviewRecord,
  ReviewRequest,
} from "../types";
import { SPEC_VERSION } from "../types";
import { createCandidateCheckout } from "./checkout";
import {
  parseReviewEvents,
  reaskArgv,
  reviewArgv,
  reviewProvider,
  type ReviewCommandAgent,
  type ReviewCommandReply,
  type ReviewCommandRunner,
} from "./command";
import { findingsJsonSchema, parseFindings, reaskPrompt } from "./findings";

const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

const DEFAULT_EVALUATOR: ProducerIdentity = { name: "paws", version: "0.1" };

export type ReviewerOptions = {
  /** Agent whose own review command runs: `codex exec review` or Claude `/code-review`. */
  agent: ReviewCommandAgent;
  /** Reviewer profile's model, passed with the command's model flag. */
  model: string;
  /** Executable to start. Defaults to `codex` or `claude`. */
  command?: string;
  evaluator?: ProducerIdentity;
  /** Evidence attempt written on the review record. Defaults to 1. */
  attempt?: number;
};

export type RecordedReview = {
  status: "recorded";
  candidate: CandidateIdentity;
  producer: ReviewProducer;
  findings: Finding[];
  artifacts: Artifact[];
  record: ReviewRecord;
};

export type InvalidReview = {
  status: "invalid";
  candidate: CandidateIdentity;
  producer: ReviewProducer;
  reason: string;
};

/**
 * A recorded review carries schema-valid findings and does not decide pass or fail.
 * An invalid review is blocked. An empty finding list is not a substitute for it.
 */
export type ReviewRunResult = RecordedReview | InvalidReview;

/**
 * Closeout {@link ReviewRequest} reviewer on the agent's own review command.
 * The command runs in a detached checkout of `head` and reviews `base..head`
 * with its own rubric and the repository's `AGENTS.md` or `CLAUDE.md`. The policy
 * skill stays in the digest and is not sent. Independence is left for the
 * evaluator. This port records identities and findings.
 */
export function createReviewer(runner: ReviewCommandRunner, options: ReviewerOptions) {
  const evaluator = options.evaluator ?? DEFAULT_EVALUATOR;
  const attempt = options.attempt ?? 1;
  return {
    async review(request: ReviewRequest): Promise<ReviewRunResult> {
      const candidate = passThrough(request.candidate);
      const blank = blankProducer(options);
      try {
        assertCommit(request.base, "base");
        assertCommit(request.head, "head");
      } catch (error) {
        journalCaught(error, "reviewer.review.assertCommit", null);
        return invalid(candidate, blank, messageOf(error));
      }
      let checkout: Awaited<ReturnType<typeof createCandidateCheckout>>;
      try {
        checkout = await createCandidateCheckout(
          request.worktree,
          request.head,
          request.checkoutExclusions,
        );
      } catch (error) {
        journalCaught(error, "reviewer.review.createCandidateCheckout", null);
        return invalid(candidate, blank, messageOf(error));
      }
      try {
        const outcome = await runReviewCommand(runner, {
          agent: options.agent,
          ...(options.command !== undefined ? { command: options.command } : {}),
          model: options.model,
          base: request.base,
          head: request.head,
          cwd: checkout.path,
        });
        if (!outcome.ok) return invalid(candidate, outcome.producer, outcome.reason);
        return recorded(
          { request, candidate, evaluator, attempt },
          outcome.producer,
          outcome.findings,
        );
      } finally {
        await checkout.remove();
      }
    },
  };
}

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
export type ReviewCommandOutcome =
  | { ok: true; producer: ReviewProducer; findings: Finding[] }
  | { ok: false; producer: ReviewProducer; reason: string };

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
  if (firstParsed.ok) return { ok: true, producer: first.producer, findings: firstParsed.findings };
  if (!first.reply.session) {
    return {
      ok: false,
      producer: first.producer,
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
      prompt: reaskPrompt(firstParsed.reason),
    }),
    first.reply,
  );
  if (!second.ok) return second;
  const secondParsed = parseFindings(second.reply.text);
  if (!secondParsed.ok)
    return { ok: false, producer: second.producer, reason: secondParsed.reason };
  return { ok: true, producer: second.producer, findings: secondParsed.findings };
}

type Invocation =
  | { ok: true; reply: ReviewCommandReply; producer: ReviewProducer }
  | { ok: false; producer: ReviewProducer; reason: string };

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
  const producer = producerOf(reply, input.options);
  const name = argv.slice(0, 3).join(" ");
  if (result.timedOut) return { ok: false, producer, reason: `${name} timed out` };
  if (result.exitCode !== 0) {
    const detail = reply.error ?? lastLine(result.stderr) ?? lastLine(result.stdout);
    const status = result.exitCode === null ? "did not start" : `exited ${result.exitCode}`;
    return {
      ok: false,
      producer,
      reason: detail ? `${name} ${status}: ${detail}` : `${name} ${status}`,
    };
  }
  if (reply.error) return { ok: false, producer, reason: `${name} failed: ${reply.error}` };
  return { ok: true, reply, producer };
}

function recorded(
  input: {
    request: ReviewRequest;
    candidate: CandidateIdentity;
    evaluator: ProducerIdentity;
    attempt: number;
  },
  producer: ReviewProducer,
  findings: Finding[],
): RecordedReview {
  const artifacts: Artifact[] = [];
  const record: ReviewRecord = {
    specVersion: SPEC_VERSION,
    recordType: "review",
    ...(input.candidate.task ? { task: input.candidate.task } : {}),
    itemId: input.request.item.id,
    base: input.request.base,
    head: input.request.head,
    policyDigest: input.request.policyDigest,
    attempt: input.attempt,
    evaluator: input.evaluator,
    producer,
    findings,
    artifacts,
  };
  return {
    status: "recorded",
    candidate: input.candidate,
    producer,
    findings,
    artifacts,
    record,
  };
}

function invalid(
  candidate: CandidateIdentity,
  producer: ReviewProducer,
  reason: string,
): InvalidReview {
  return { status: "invalid", candidate, producer, reason };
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

function passThrough(candidate: CandidateIdentity): CandidateIdentity {
  return {
    ...(candidate.task !== undefined ? { task: candidate.task } : {}),
    session: candidate.session,
    model: candidate.model,
    provider: candidate.provider,
  };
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
