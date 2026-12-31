import type { Press } from "./page";
import type { Saved } from "./store";

/* Why: What the person read on the row. Paws adds a line to the brief that says which plugin it came from. */
export type Plan = Readonly<{
  title: string;
  brief: string;
  /* Why: What has to be true when the work is done. */
  accept: string;
  /* Why: One of the repositories that a form field with `shows: "repository"` offers. */
  repository: string;
}>;

export interface StartPart {
  /* Security: Works only with the press that Paws gave to `run`, and once. The person who pressed owns the work. */
  work<V extends object>(
    press: Pick<Press<V>, "id" | "row">,
    plan: Plan,
    then: Partial<NoInfer<V>>,
  ): Promise<Saved<V>>;
}
