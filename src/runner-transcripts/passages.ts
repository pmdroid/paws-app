import { sessionCleaner } from "./redact";
import { transcriptEvents } from "./transcript";

export const SESSION_RULES_VERSION = 1;

type Transcript = { at: number; bytes: Buffer };
type Message = { at: number; text: string };
type Passage = Message & { kind: "agent" | "person" | "plan" | "change" };

function* transcriptPassages({ at, bytes }: Transcript): Generator<Passage> {
  let plan: Passage | undefined;
  let answer: Passage | undefined;
  const updates = new Set<string>();
  for (const entry of transcriptEvents(bytes, new Date(at).toISOString())) {
    const { message, update } = entry;
    if (message !== undefined) {
      answer ??= { at: Date.parse(entry.at), kind: "agent", text: "" };
      answer.text += message;
      continue;
    }
    if (
      answer &&
      (entry.event.type === "prompt_complete" || update?.sessionUpdate === "tool_call")
    ) {
      yield answer;
      answer = undefined;
    }
    if (!update) continue;
    let steps: unknown;
    if (update.sessionUpdate === "plan") steps = update.entries;
    else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const id = update.toolCallId;
      const name = update.rawInput?.tool ?? update.title ?? update.name;
      const named = typeof name === "string" && /^(?:mcp__\w+__)?update_plan$/.test(name);
      if (named && typeof id === "string") updates.add(id);
      if (named || updates.has(id))
        steps = update.rawInput?.steps ?? update.rawInput?.arguments?.steps;
    }
    if (Array.isArray(steps)) {
      const text = steps
        .flatMap((step) => (typeof step?.content === "string" ? [step.content] : []))
        .join("\n");
      plan = text ? { kind: "plan", at: Date.parse(entry.at), text } : undefined;
    }
  }
  if (answer) yield answer;
  if (plan) yield plan;
}

function* paragraphs(text: string) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + 2000);
    if (end < text.length) {
      const paragraph = start + text.slice(start, end + 2).lastIndexOf("\n\n");
      if (paragraph > start) end = paragraph;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    const part = text.slice(start, end).trim();
    if (part) yield part;
    start = end;
    while (text[start] === "\n") start++;
  }
}

export function sessionPassages(
  input: {
    transcripts: readonly Transcript[];
    messages: readonly Message[];
    changedPaths: readonly string[];
    changedAt?: number;
  },
  options: { secrets: readonly string[] },
) {
  const clean = sessionCleaner(options.secrets);
  const passages: Passage[] = [];
  let leftOut = 0;
  const add = (source: Passage) => {
    const text = clean(source.text.replaceAll("\r\n", "\n"));
    if (text === null) {
      leftOut++;
      return;
    }
    for (const part of paragraphs(text)) passages.push({ ...source, text: part });
  };
  for (const { at, text } of input.messages) add({ at, text, kind: "person" });
  for (const transcript of input.transcripts)
    for (const passage of transcriptPassages(transcript)) add(passage);
  const paths = input.changedPaths.filter((path) => clean(path) === path);
  if (paths.length)
    add({
      kind: "change",
      at: input.changedAt ?? input.transcripts.at(-1)?.at ?? 0,
      text: paths.join("\n"),
    });
  passages.sort((a, b) => a.at - b.at);
  return { passages, paths, leftOut, rulesVersion: SESSION_RULES_VERSION };
}
