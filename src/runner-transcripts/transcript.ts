import { journalCaught } from "../journal";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { redactTranscriptText } from "./redact";

type TranscriptEntry = {
  at: string;
  text: string;
  session: number;
  kind: "system" | "tool" | "elicitation" | "err";
};

export function* fullAgentTranscript(
  sources: readonly (Buffer | undefined)[],
  fallbackAt: string,
  env: NodeJS.ProcessEnv,
): Generator<TranscriptEntry> {
  const sessions = { started: 0 };
  for (const bytes of sources) if (bytes) yield* parseTranscript(bytes, fallbackAt, env, sessions);
}

const SESSION_STARTS = ["Starting on ", "Starting a new session", "Continuing the agent's session"];

export function readLocalAgentTranscript(home: string | undefined, runId: string) {
  if (!home || !/^[A-Za-z0-9_-]+$/.test(runId)) return;
  let fd: number | undefined;
  try {
    const root = realpathSync(join(home, "runs"));
    const directory = realpathSync(join(root, runId));
    if (!directory.startsWith(`${root}${sep}`) || directory !== join(root, runId)) return;
    fd = openSync(
      join(directory, "acp.jsonl"),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 16_777_216) return;
    const bytes = Buffer.alloc(info.size);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    return bytes.subarray(0, size);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      journalCaught(error, "transcript.readLocalAgentTranscript", null);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function* transcriptEvents(bytes: Buffer, at: string) {
  for (const line of bytes.toString("utf8").split("\n")) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // Security: Parse errors can include session text. Skip broken and unfinished records silently.
      continue;
    }
    if (typeof record?.t === "string" && Number.isFinite(Date.parse(record.t))) at = record.t;
    const event = record?.event;
    if (!event || typeof event !== "object") continue;
    const update = event.type === "session_update" ? event.update : undefined;
    const message =
      update?.sessionUpdate === "agent_message_chunk" &&
      update.content?.type === "text" &&
      typeof update.content.text === "string"
        ? (update.content.text as string)
        : undefined;
    yield { at, event, update, message };
  }
}

function* parseTranscript(
  bytes: Buffer,
  fallbackAt: string,
  env: NodeJS.ProcessEnv,
  sessions: { started: number },
): Generator<TranscriptEntry> {
  try {
    let pending: TranscriptEntry | undefined;
    let message = false;
    const terminal = new Map<
      string,
      { at: string; title: string; text: string; session: number }
    >();
    const tools = new Map<string, { title?: string; kind?: string }>();
    const session = () => Math.max(1, sessions.started);
    for (const { at, event, update, message: answer } of transcriptEvents(bytes, fallbackAt)) {
      try {
        let kind: TranscriptEntry["kind"] = "system";
        let text = "";
        let chunk = false;
        if (event?.type === "progress") {
          text = event.text;
          if (typeof text === "string" && text.startsWith("Tool: ")) kind = "tool";
          else chunk = true;
          if (typeof text === "string" && SESSION_STARTS.some((start) => text.startsWith(start))) {
            sessions.started += 1;
            message = false;
          }
        } else if (event?.type === "session_update") {
          if (answer !== undefined) {
            text = answer;
            chunk = true;
          } else if (["tool_call", "tool_call_update"].includes(update?.sessionUpdate)) {
            const previous = tools.get(update.toolCallId);
            const tool = {
              title: update.title ?? previous?.title,
              kind: update.kind ?? previous?.kind,
            };
            if (typeof update.toolCallId === "string") tools.set(update.toolCallId, tool);
            if (
              tool.kind === "think" ||
              tool.kind === "switch_mode" ||
              (update.sessionUpdate === "tool_call_update" && !previous && !update.kind)
            )
              continue;
            kind = "tool";
            text = [tool.title, update.status]
              .filter((value) => typeof value === "string")
              .join(" · ");
            if (update.rawInput !== undefined) text += `\nInput: ${toolValue(update.rawInput)}`;
            if (update.rawOutput !== undefined) text += `\n${toolValue(update.rawOutput)}`;
            else
              for (const part of update.content ?? [])
                if (part.type === "content" && part.content?.type === "text")
                  text += `\n${part.content.text}`;
            for (const key of ["terminal_output", "terminal_output_delta"])
              if (typeof update["_meta"]?.[key]?.data === "string")
                terminal.set(update.toolCallId, {
                  at,
                  session: terminal.get(update.toolCallId)?.session ?? session(),
                  title: tool.title ?? "Tool output",
                  text: (terminal.get(update.toolCallId)?.text ?? "") + update["_meta"][key].data,
                });
            if (
              ["completed", "failed"].includes(update.status) &&
              terminal.has(update.toolCallId)
            ) {
              text += `\n${terminal.get(update.toolCallId)!.text}`;
              terminal.delete(update.toolCallId);
            }
          }
        } else if (event?.type === "ask_team") {
          kind = "elicitation";
          text = event.question;
        } else if (event?.type === "hook_failed") {
          kind = "err";
          const when = HOOK_LABELS[event.hookEvent] ?? "a hook event";
          text = `Workspace hook failed (${when}): ${event.command} · ${event.reason}`;
        } else if (event?.type === "error") {
          kind = "err";
          text = event.message;
        } else if (event?.type === "prompt_complete")
          text = `Agent turn ended: ${event.stopReason}`;
        if (typeof text !== "string" || !text.length || (!chunk && !text.trim())) continue;
        const entryText = text;
        if (chunk && message && pending) pending.text += entryText;
        else {
          if (pending) yield { ...pending, text: redactTranscriptText(pending.text, env) };
          pending = { at, kind, text: entryText, session: session() };
        }
        message = chunk;
      } catch {
        continue;
      }
    }
    if (pending) yield { ...pending, text: redactTranscriptText(pending.text, env) };
    for (const output of terminal.values())
      yield {
        at: output.at,
        kind: "tool",
        session: output.session,
        text: redactTranscriptText(`${output.title}\n${output.text}`, env),
      };
  } catch {
    journalCaught(new Error("Invalid transcript"), "transcript.parseTranscript", null);
  }
}

const HOOK_LABELS: Record<string, string> = {
  after_edit: "after a file edit",
  before_shell: "before a shell command",
  before_tool: "before a tool call",
  stop: "when the agent stops",
  session_start: "when a session starts",
};

function toolValue(value: unknown): string {
  if (typeof value === "string") return value;
  return (
    JSON.stringify(value, (key, entry) =>
      /reasoning|thought|analysis/i.test(key)
        ? undefined
        : /api.?key|password|secret|token|authorization|cookie|credential|private.?key/i.test(key)
          ? "[redacted]"
          : entry,
    ) ?? ""
  );
}
