import {
  Changed,
  Evidence,
  Merged,
  Message,
  Passed,
  Period,
  Proposal,
  Pull,
  Report,
  Work,
  type Contract,
  type Step,
} from "../plugins";
import { redactAgentText } from "../runner-protocol";
import { words } from "./definition";

const KNOWN: ReadonlyMap<string, Contract<unknown>> = new Map(
  [Report, Period, Evidence, Proposal, Work, Changed, Passed, Pull, Merged, Message].map(
    (one) => [one.name, one as Contract<unknown>] as const,
  ),
);
const MOST_BYTES = 256 * 1024;

/* Security: Two plugins meet at a contract, so for the names that Paws knows its own schema counts, not the plugin's. */
export function checkedGives(contract: Contract, value: unknown): unknown {
  const read = (KNOWN.get(contract.name) ?? contract).schema.safeParse(value);
  if (!read.success) throw new Error(`This isn't ${contract.name}. ${words(read.error, "gives")}`);
  if (Buffer.byteLength(JSON.stringify(read.data) ?? "") > MOST_BYTES)
    throw new Error(`The result is larger than ${MOST_BYTES / 1024} KB.`);
  return read.data;
}

export function checkedResult(
  step: Step,
  settings: unknown,
  came: Readonly<{ gives: unknown; choice?: string }>,
) {
  const gives = checkedGives(step.gives, came.gives);
  const choices = step.choices?.(settings) ?? [];
  if (choices.length ? !choices.includes(came.choice ?? "") : came.choice !== undefined)
    throw new Error(`The step can't go the way "${came.choice ?? "none"}".`);
  return came.choice === undefined ? { gives } : { gives, choice: came.choice };
}

/* Security: A secret that a plugin read must not get into a result, a page or the helper. */
export function withoutSecrets<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redactAgentText(value, secrets) as T;
  if (Array.isArray(value)) return value.map((one) => withoutSecrets(one, secrets)) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [key, withoutSecrets(one, secrets)]),
  ) as T;
}
