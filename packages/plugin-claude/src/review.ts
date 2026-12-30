import type { ReviewProgram } from "../../../src/plugins/api";

const LEVELS = ["low", "medium", "high", "xhigh", "max"];
const MAX_FINDINGS = 5;

function level(effort = "medium"): string {
  if (!LEVELS.includes(effort))
    throw new Error(
      `Claude's review does not offer the effort ${effort}. Choose ${LEVELS.join(", ")}.`,
    );
  return effort;
}

const words = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function answerArgs(input: { model: string; schema: string; instructions?: string }): string[] {
  const instructions = input.instructions?.trim();
  return [
    "--permission-mode",
    "plan",
    "--model",
    input.model,
    "--output-format",
    "stream-json",
    "--verbose",
    "--json-schema",
    input.schema,
    "--settings",
    JSON.stringify({ disableAllHooks: true }),
    ...(instructions ? ["--append-system-prompt", instructions] : []),
  ];
}

export const claudeReview: ReviewProgram = {
  name: "Claude /code-review",
  routed: null,
  start: (input) => [
    input.command ?? "claude",
    "-p",
    ...answerArgs(input),
    `/code-review ${level(input.effort)} --max-findings ${MAX_FINDINGS} ${input.base}..${input.head}`,
  ],
  askAgain: (input) => [
    input.command ?? "claude",
    "-p",
    "--resume",
    input.session,
    ...answerArgs(input),
    input.prompt,
  ],
  secondQuestion: "repeat",
  endEvent: "result",
  spent(event) {
    const usage = (event.usage ?? {}) as Record<string, unknown>;
    return {
      input: usage.input_tokens,
      output: usage.output_tokens,
      cachedRead: usage.cache_read_input_tokens,
      cachedWrite: usage.cache_creation_input_tokens,
      inputHasCache: false,
      dollars: event.total_cost_usd,
    };
  },
  reader: () => (event, reply) => {
    reply.session = words(event.session_id) ?? reply.session;
    if (event.type !== "result") return;
    if (event.is_error === true)
      reply.error = words(event.result) ?? words(event.subtype) ?? "review failed";
    else
      reply.text =
        event.structured_output == null
          ? (words(event.result) ?? "")
          : JSON.stringify(event.structured_output);
  },
};
