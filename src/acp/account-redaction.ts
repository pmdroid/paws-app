import type { RunAgentResult, AcpEventListener, AcpEvent } from "./types";

// Security: A sign-in may be removed or renewed by the time a turn reports an error.
export class AccountRedaction {
  #values: string[] = [];
  #prefixes = new Map<string, Uint32Array>();
  resetOnTool = false;
  beforeText?: (text: string) => string;
  refresh?: () => void;

  remember(values: readonly string[]) {
    for (const value of values) {
      if (!value) continue;
      for (const form of [value, JSON.stringify(value).slice(1, -1)])
        if (!this.#values.includes(form)) this.#values.push(form);
    }
    this.#values.sort((a, b) => b.length - a.length);
  }

  get active() {
    return this.#values.length > 0;
  }

  contains(input: string): boolean {
    return this.#values.some((value) => input.includes(value));
  }

  text(input: string): string {
    if (this.beforeText && this.contains(input)) input = this.beforeText(input);
    // Invariant: Redaction must not expand bounded protocol fields, including byte-limited tails.
    for (const value of this.#values)
      input = input.replaceAll(
        value,
        value.length >= 10 ? "[redacted]" : value === "*" ? "#" : "*",
      );
    return input;
  }

  // Security: Withhold only the suffix that could complete a sign-in in the next chunk.
  incomplete(text: string): number {
    let keep = 0;
    for (const value of this.#values) {
      if (value.length <= keep + 1 || !text.length) continue;
      let prefix = this.#prefixes.get(value);
      if (!prefix) {
        prefix = new Uint32Array(value.length);
        for (let i = 1, n = 0; i < value.length; i++) {
          while (n && value[n] !== value[i]) n = prefix[n - 1]!;
          if (value[n] === value[i]) n++;
          prefix[i] = n;
        }
        this.#prefixes.set(value, prefix);
      }
      let n = 0;
      for (let i = Math.max(0, text.length - value.length + 1); i < text.length; i++) {
        while (n && value[n] !== text[i]) n = prefix[n - 1]!;
        if (value[n] === text[i]) n++;
      }
      keep = Math.max(keep, n);
    }
    return keep;
  }

  bytes(input: string): string {
    for (const value of this.#values)
      if (input.includes(Buffer.from(value).toString("latin1")))
        throw new Error("An account sign-in prevents a safe session snapshot.");
    return input;
  }

  turn(input: RunAgentResult): RunAgentResult {
    const { role, stopReason, failureReason, agentFailure } = input;
    return {
      ...this.record(input, "schema"),
      role,
      stopReason,
      ...(failureReason ? { failureReason } : {}),
      ...(agentFailure ? { agentFailure } : {}),
    };
  }

  record<T>(input: T, typed: boolean | "schema" = false): T {
    this.refresh?.();
    if (!this.active) return input;
    return JSON.parse(
      JSON.stringify(input, (_, value: unknown) => {
        if (typeof value === "string") return this.text(value);
        if (!value || typeof value !== "object" || Array.isArray(value)) return value;
        if (typed === "schema" || (typed && value === input)) return value;
        // Security: A tool may use an account value as a property name in its output.
        if (Object.keys(value).every((key) => this.text(key) === key)) return value;
        return Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [this.text(key), entry]),
        );
      }),
    ) as T;
  }

  caught(error: unknown): unknown {
    this.refresh?.();
    if (!this.active) return error;
    if (error instanceof SyntaxError) return "Invalid agent response";
    return this.text(error instanceof Error ? error.message : String(error));
  }
}

export function accountChunks(keys: AccountRedaction, send: AcpEventListener) {
  const pending = new Map<
    string,
    { text: string; hidden: number; event: (text: string) => AcpEvent }
  >();
  const finish = () => {
    const entries = [...pending.values()];
    pending.clear();
    return Promise.all(
      entries.map(({ event, text, hidden }) => {
        if (text.length > hidden) return send(event(text.length >= 4 ? "*" : text.slice(hidden)));
      }),
    ).then(() => {});
  };
  const emit: AcpEventListener = (raw) => {
    if (raw.type === "prompt_complete" && pending.size) {
      if (raw.stopReason === "end_turn") return finish().then(() => send(raw));
      pending.clear();
    }
    if (raw.type !== "session_update") return send(raw);
    const { update } = raw;
    if (keys.resetOnTool && update.sessionUpdate === "tool_call") {
      // Invariant: A helper starts a new answer after a tool call. Keep the old suffix only for matching.
      const prior = pending.get("agent_message_chunk");
      if (prior) prior.hidden = prior.text.length;
    }
    if (
      update.sessionUpdate !== "agent_message_chunk" &&
      update.sessionUpdate !== "agent_thought_chunk"
    )
      return send(raw);
    const { content, sessionUpdate } = update;
    if (content.type !== "text") return send(raw);
    keys.refresh?.();
    if (!keys.active) return send(raw);
    const event = (text: string): AcpEvent => ({
      ...raw,
      update: { ...update, content: { ...content, text } },
    });
    const prior = pending.get(sessionUpdate);
    const combined = (prior?.text ?? "") + content.text;
    const clean = keys.text(combined);
    const cut = clean.length - keys.incomplete(clean);
    const hidden =
      prior?.hidden && clean.startsWith(prior.text.slice(0, prior.hidden)) ? prior.hidden : 0;
    if (cut === clean.length) pending.delete(sessionUpdate);
    else
      pending.set(sessionUpdate, {
        text: clean.slice(cut),
        hidden: Math.max(0, hidden - cut),
        event,
      });
    if (cut > hidden || !combined.length) return send(event(clean.slice(hidden, cut)));
  };
  return emit;
}
