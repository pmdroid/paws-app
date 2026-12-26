import type { RunAgentResult } from "./types";

// Security: A sign-in may be removed or renewed by the time a turn reports an error.
export class AccountRedaction {
  #values: string[] = [];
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

  bytes(input: string): string {
    for (const value of this.#values)
      if (input.includes(Buffer.from(value).toString("latin1")))
        throw new Error("An account sign-in prevents a safe session snapshot.");
    return input;
  }

  turn(input: RunAgentResult): RunAgentResult {
    const { role, stopReason, failureReason } = input;
    return {
      ...this.record(input, "schema"),
      role,
      stopReason,
      ...(failureReason ? { failureReason } : {}),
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
