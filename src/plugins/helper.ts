import type { z } from "zod";
import type { JsonValue } from "./api";
import type { ExtensionHost, WorkParts } from "./extension-parts";
import { valueSchema } from "./settings-schema";
import type { Collection, Row, Saved } from "./store";

type Schema = Readonly<Record<string, JsonValue>>;
type Paws<N extends readonly string[]> = Readonly<
  ExtensionHost & Pick<WorkParts, N[number] & keyof WorkParts>
>;

/* Why: `running` also stands for a run that waits for its turn since an earlier start. `limit` is the monthly or the daily one. */
export type HelperStart = "queued" | "running" | "off" | "limit";

export interface HelperPart {
  /* Invariant: One run at a time for a row. The same row again gives the run that is under way, and a changed row replaces it. */
  start(row: Pick<Row, "key">): Promise<HelperStart>;
}

/* Security: `data` is text from outside. The model gets it as a quote, without addresses, numbers and keys. */
export type HelperQuestion = Readonly<{ task: string; data: string }>;

export type Answered<V extends object = object, A extends object = object> = Readonly<{
  row: Row<V>;
  answer: A;
  /* Invariant: Writes only this row, and only while it is the one that the helper read. */
  change(patch: Partial<V>): Promise<Saved<V>>;
}>;

export type ExtensionHelper<N extends readonly string[] = readonly string[]> = Readonly<{
  reads: string;
  /* Security: Only tools that read, from the MCP servers that an admin gave the role "helper". */
  tools?: true;
  answer: Schema;
  // Why: Methods, so a helper for certain rows is also a helper for the list of all helpers.
  ask(paws: Paws<N>, row: Row): Promise<HelperQuestion>;
  save(paws: Paws<N>, done: Answered): Promise<Saved>;
}>;

/* Why: Takes the types of the row and the answer from their schemas, so a plugin needs no cast. */
export function helper<const N extends readonly string[], V extends object, A extends object>(
  _needs: N,
  about: {
    reads: Collection<V>;
    tools?: true;
    answer: z.ZodType<A> & z.ZodObject;
    ask(paws: Paws<N>, row: Row<NoInfer<V>>): Promise<HelperQuestion>;
    save(paws: Paws<N>, done: Answered<NoInfer<V>, NoInfer<A>>): Promise<Saved<NoInfer<V>>>;
  },
): ExtensionHelper<N> {
  const { reads, answer, ...rest } = about;
  return Object.freeze({
    ...rest,
    reads: reads.name,
    answer: valueSchema(answer),
  }) as unknown as ExtensionHelper<N>;
}
