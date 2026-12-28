import type { ReviewProgram } from "../../../src/plugins/api";
import { CODEX_ROUTE } from "./run-home";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

const words = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const effortArgs = (effort: string | undefined) =>
  effort ? ["-c", `model_reasoning_effort=${effort}`] : [];

function reviewPrompt(base: string, head: string, instructions: string): string {
  return [
    `Review the code changes from base commit ${base} to head commit ${head}. Run \`git diff ${base}..${head}\` to inspect them. Provide prioritized, actionable findings.`,
    "",
    instructions,
  ].join("\n");
}

export const codexReview: ReviewProgram = {
  name: "codex exec review of",
  routed: (env) => !!env.CODEX_HOME && env.MODEL_PROVIDER === CODEX_ROUTE,
  start(input) {
    const instructions = input.instructions?.trim();
    return [
      input.command ?? "codex",
      "exec",
      "review",
      ...(instructions ? [] : ["--base", input.base]),
      "--model",
      input.model,
      ...effortArgs(input.effort),
      "--json",
      ...(instructions ? [reviewPrompt(input.base, input.head, instructions)] : []),
    ];
  },
  askAgain: (input) => [
    input.command ?? "codex",
    "exec",
    "resume",
    input.session,
    "--model",
    input.model,
    ...effortArgs(input.effort),
    "--json",
    "--output-schema",
    input.schemaPath,
    input.prompt,
  ],
  secondQuestion: "convert",
  endEvent: "turn.completed",
  spent(event) {
    const usage = record(event.usage);
    return {
      input: usage.input_tokens,
      output: usage.output_tokens,
      cachedRead: usage.cached_input_tokens,
      thought: usage.reasoning_output_tokens,
      inputHasCache: true,
    };
  },
  reader() {
    const failed = new Set<string>();
    return (event, reply) => {
      if (event.type === "thread.started") reply.session = words(event.thread_id) ?? reply.session;
      if (event.type === "turn.failed" || event.type === "error")
        reply.error =
          words(record(event.error).message) ?? words(event.message) ?? "the review turn failed";
      if (event.type !== "item.completed") return;
      const item = record(event.item);
      if (item.type === "agent_message" && typeof item.text === "string") reply.text = item.text;
      if (item.type !== "command_execution") return;
      const command = words(item.command) ?? "";
      const output = words(item.aggregated_output) ?? "";
      if (item.status === "failed" || (typeof item.exit_code === "number" && item.exit_code !== 0))
        failed.add(command);
      else if (item.exit_code === 0 && failed.size && output) {
        if (/^diff --git /m.test(output) && /^@@ -\d+.* \+\d+.* @@/m.test(output)) failed.clear();
        else if (command) failed.delete(command);
      }
      if (failed.size) reply.inspectionFailed = true;
      else delete reply.inspectionFailed;
    };
  },
};
