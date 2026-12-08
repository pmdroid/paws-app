import { journalCaught } from "../journal";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import type { StatusActivity, TranscriptEntry } from "../contract";
import { redactCloseoutText } from "../server/artifact";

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

function* parseTranscript(
  bytes: Buffer,
  fallbackAt: string,
  env: NodeJS.ProcessEnv,
  sessions: { started: number },
): Generator<TranscriptEntry> {
  try {
    const lines = bytes.toString("utf8").split("\n");
    let pending: TranscriptEntry | undefined;
    let message = false;
    const terminal = new Map<
      string,
      { at: string; title: string; text: string; session: number }
    >();
    const tools = new Map<string, { title?: string; kind?: string }>();
    // A line without a time belongs to the session around it, not to the run's start.
    let lastAt = fallbackAt;
    const session = () => Math.max(1, sessions.started);
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      try {
        let record;
        try {
          record = JSON.parse(line);
        } catch (parseError) {
          // The writer may still be appending the last line.
          if (index === lines.length - 1) continue;
          throw parseError;
        }
        const event = record.event;
        if (typeof record.t === "string" && Number.isFinite(Date.parse(record.t)))
          lastAt = record.t;
        const at = lastAt;
        let kind: StatusActivity["kind"] = "system";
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
          const update = event.update;
          if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            text = update.content.text;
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
        } else if (event?.type === "github_read_failed") {
          kind = "err";
          text = `GitHub read access: not delivered (${event.reason})`;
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
      } catch (caughtError1) {
        journalCaught(caughtError1, "transcript.readFile.parse", null);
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
  } catch (caughtError2) {
    journalCaught(caughtError2, "transcript.parseTranscript", null);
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

function redactTranscriptText(text: string, env: NodeJS.ProcessEnv): string {
  return redactCloseoutText(text, env)
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, "$1 [redacted]")
    .replace(
      /\b([\w-]*(?:api[_-]?key|password|secret|token|authorization|cookie)[\w-]*["']?\s*[:=]\s*)(\[redacted\]|"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      (_match, prefix: string, value: string) =>
        `${prefix}${value.startsWith('"') ? '"[redacted]"' : value.startsWith("'") ? "'[redacted]'" : "[redacted]"}`,
    )
    .replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
      try {
        const url = new URL(raw);
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.href;
      } catch (caughtError3) {
        journalCaught(caughtError3, "transcript.redactTranscriptText", null);
        return "[redacted URL]";
      }
    });
}
