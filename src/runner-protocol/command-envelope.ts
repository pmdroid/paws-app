import { z } from "zod";
import { RunnerAgentCredentialSchema, type RunnerAgentCredential } from "./agent-credentials";
import { RunnerCommandSchema, type RunnerCommand } from "./commands";

const COMMAND_MAX_BYTES = 393_216;

/* Invariant: One command as Paws answers it. The sign-in is added when it is sent and never saved with it. */
export type RunnerCommandEnvelope = { payload: RunnerCommand; credential?: RunnerAgentCredential };

export const RunnerCommandEnvelopeSchema = z.strictObject({
  payload: z.record(z.string(), z.unknown()),
  credential: RunnerAgentCredentialSchema.optional(),
});

export function runnerCommandEnvelope(input: RunnerCommand): RunnerCommandEnvelope {
  const json = canonicalJson(RunnerCommandSchema.parse(input));
  if (Buffer.byteLength(json) > COMMAND_MAX_BYTES) throw new Error("Runner command is too large.");
  return { payload: JSON.parse(json) };
}

/* Why: Commands saved before runners had tokens are signed, with the payload as base64url text. Their work goes on after the update. */
export function savedRunnerCommand(envelope: string): unknown {
  const { payload } = JSON.parse(envelope) as { payload: unknown };
  return typeof payload === "string"
    ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    : payload;
}

/* Why: The database hands a saved command back with its keys in another order, so commands are compared and measured in this form. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const object = entry as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, object[key]]),
    );
  });
}
