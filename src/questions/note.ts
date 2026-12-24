import type { QuestionOption } from "./channel";

export function elicitationBody(
  question: string,
  context?: string,
  options: readonly QuestionOption[] = [],
): string {
  const lines = [question.trim()];
  if (context !== undefined && context.trim() !== "") {
    lines.push("", context.trim());
  }
  if (options.length > 0)
    lines.push("", "Reply with one of the options, or answer in your own words.");
  return lines.join("\n");
}

export { handoffNote } from "../core";
