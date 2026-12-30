import type { z } from "zod";
import type { ExtensionHost, WorkParts } from "./extension-parts";
import type { JsonValue } from "./api";
import { valueSchema } from "./settings-schema";
import type { Collection, Row, Saved } from "./store";

export const PAGE_ICONS = [
  "bell",
  "book",
  "chart",
  "check",
  "clock",
  "flag",
  "inbox",
  "list",
  "note",
  "search",
  "shield",
  "tag",
] as const;
export type PageIcon = (typeof PAGE_ICONS)[number];

type Schema = Readonly<Record<string, JsonValue>>;
type Paws<N extends readonly string[]> = Readonly<
  ExtensionHost & Pick<WorkParts, N[number] & keyof WorkParts>
>;

/* Why: What the person reads after a button ran. `done` may also say what happened outside of the row. */
export type Pressed<V extends object = object> =
  | Saved<V>
  | Readonly<{ kind: "done"; message?: string } | { kind: "refused"; reason: string }>;

export type Press<V extends object = object, F extends object = object> = Readonly<{
  /* Invariant: One ID for one press, also when it is sent again. */
  id: string;
  row: Row<V>;
  form: F;
  /* Invariant: Writes only this row, and only while it is the one that the person saw. */
  change(patch: Partial<V>): Promise<Saved<V>>;
}>;

export type PageButton<N extends readonly string[] = readonly string[]> = Readonly<{
  label: string;
  /* Why: Asked in a dialog before the button runs. */
  question?: string;
  form?: Schema;
  when?: Schema;
  adminOnly?: true;
  // Why: A method, so a page for certain rows is also a page for the list of all pages.
  run(paws: Paws<N>, press: Press): Promise<Pressed>;
}>;

export type ExtensionPage<N extends readonly string[] = readonly string[]> = Readonly<{
  title: string;
  icon: PageIcon;
  shows: string;
  columns: readonly string[];
  filters?: readonly string[];
  /* Why: Without it, the row that changed last comes first. */
  sort?: Readonly<{ by: string; order: "up" | "down" }>;
  adminOnly?: true;
  buttons?: Readonly<Record<string, PageButton<N>>>;
}>;

type Name<V> = Extract<keyof V, string>;
type ButtonOf<N extends readonly string[], V extends object, F extends object> = Readonly<{
  label: string;
  question?: string;
  form?: z.ZodType<F> & z.ZodObject;
  when?: Partial<NoInfer<V>>;
  adminOnly?: true;
  run(paws: Paws<N>, press: Press<V, F>): Promise<Pressed<V>>;
}>;

/* Why: Gives `form` the type of the button's own schema. A button without a form needs no helper. */
export const button = <const N extends readonly string[], V extends object, F extends object>(
  _needs: N,
  _shows: Collection<V>,
  about: ButtonOf<N, V, F>,
): ButtonOf<N, V, object> => about;

/* Why: Takes the types of the columns, the row and the form from their schemas, so a plugin needs no cast. */
export function page<const N extends readonly string[], V extends object>(
  _needs: N,
  about: {
    title: string;
    icon: PageIcon;
    shows: Collection<V>;
    columns: readonly Name<NoInfer<V>>[];
    filters?: readonly Name<NoInfer<V>>[];
    sort?: { by: Name<NoInfer<V>>; order: "up" | "down" };
    adminOnly?: true;
    buttons?: Readonly<Record<string, ButtonOf<N, NoInfer<V>, object>>>;
  },
): ExtensionPage<N> {
  const { shows, buttons, ...rest } = about;
  return Object.freeze({
    ...rest,
    shows: shows.name,
    ...(buttons
      ? {
          buttons: Object.fromEntries(
            Object.entries(buttons).map(([id, { form, ...own }]) => [
              id,
              { ...own, ...(form ? { form: valueSchema(form) } : {}) },
            ]),
          ) as unknown as Readonly<Record<string, PageButton<N>>>,
        }
      : {}),
  });
}
