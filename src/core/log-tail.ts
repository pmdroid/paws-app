const LOG_TAIL_LINES = 60;
const LOG_TAIL_CHARS = 6000;

export function logTail(log: string): string {
  const lines = cleanLogLines(log);
  const lastError = lines.findLastIndex((line) => line.startsWith("##[error]"));
  const kept = (lastError === -1 ? lines : lines.slice(0, lastError + 1)).slice(-LOG_TAIL_LINES);
  const tail = kept
    .join("\n")
    .replace(/^(?:[ \t]*\n)+/, "")
    .trimEnd();
  return tail.length > LOG_TAIL_CHARS ? tail.slice(tail.length - LOG_TAIL_CHARS) : tail;
}

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");

export function cleanLogLines(log: string): string[] {
  return log
    .replace(ANSI_COLOUR, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, ""))
    .filter((line) => !/^##\[(?:end)?group\]/.test(line));
}
