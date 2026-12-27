export const SHORTENED_MARKER = "[Shortened by Paws to fit the runner's prompt limit.]";
const RUNNER_ERROR_LINES = 20;

export function boundRunnerError(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= RUNNER_ERROR_LINES) return text;
  const omitted = lines.length - RUNNER_ERROR_LINES;
  return `${lines.slice(0, RUNNER_ERROR_LINES).join("\n")}\n[${omitted} more ${omitted === 1 ? "line" : "lines"} left out; the full text is in the run's transcript.]`;
}
