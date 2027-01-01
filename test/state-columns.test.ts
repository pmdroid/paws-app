import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import {
  schemaTables,
  OPEN_COLUMNS,
  listedWords,
  stateProblems,
  type ListCheck,
  type OpenColumn,
  type StateColumn,
} from "./fixtures/state-columns";
import { rows, tempStore } from "./pglite";

const columns: StateColumn[] = schemaTables.flatMap((table) => {
  const { name, columns: all } = getTableConfig(table);
  return all
    .filter((column) => column.getSQLType() === "text")
    .map((column) => ({
      table: name,
      column: column.name,
      words: column.enumValues ?? null,
    }));
});

describe("the lists in the code and in the database", () => {
  let store: Awaited<ReturnType<typeof tempStore>>;
  beforeAll(async () => {
    store = await tempStore();
  });
  afterAll(() => store.close());

  test("every state column has one list, with the same words in both", async () => {
    const checks = await rows<ListCheck>(
      store.db,
      sql`SELECT c.conrelid::regclass::text AS "table", a.attname AS "column", c.conname AS name, pg_get_constraintdef(c.oid) AS definition
          FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
          WHERE c.contype = 'c' AND c.connamespace = 'public'::regnamespace AND cardinality(c.conkey) = 1`,
    );
    const plain = checks.map((check) => ({ ...check, table: check.table.replaceAll('"', "") }));
    expect(stateProblems(columns, plain, OPEN_COLUMNS)).toEqual([]);
  });
});

const listed = (...words: string[]): ListCheck => ({
  table: "thing",
  column: "state",
  name: "thing_state",
  definition: `CHECK ((state = ANY (ARRAY[${words.map((word) => `'${word}'::text`).join(", ")}])))`,
});
const state = (words: string[] | null): StateColumn => ({ table: "thing", column: "state", words });
const open: OpenColumn = { table: "thing", column: "state", reason: "A plugin chooses it." };

const CASES: [string, StateColumn[], ListCheck[], OpenColumn[], string[]][] = [
  ["the same words", [state(["a", "b"])], [listed("a", "b")], [], []],
  ["the same words in another order", [state(["a", "b"])], [listed("b", "a")], [], []],
  [
    "a word only in the code",
    [state(["a", "b"])],
    [listed("a")],
    [],
    ['thing.state: the database refuses "b"'],
  ],
  [
    "a word only in the database",
    [state(["a"])],
    [listed("a", "b")],
    [],
    [`thing.state: the code doesn't know "b"`],
  ],
  ["no list", [state(null)], [], [], ["thing.state has no word list in the schema"]],
  [
    "a list without a CHECK",
    [state(["a"])],
    [],
    [],
    ["thing.state has 0 word-list CHECKs, expected 1"],
  ],
  [
    "two CHECKs",
    [state(["a"])],
    [listed("a"), { ...listed("a"), name: "thing_state_2" }],
    [],
    ["thing.state has 2 word-list CHECKs, expected 1"],
  ],
  ["an open column", [state(null)], [], [open], []],
  [
    "an open entry without its column",
    [],
    [],
    [open],
    ["thing.state is on the open list but doesn't exist"],
  ],
  [
    "an open entry with a list",
    [state(["a"])],
    [listed("a")],
    [open],
    ["thing.state is on the open list but has a word list"],
  ],
  ["another column name", [{ table: "thing", column: "title", words: null }], [], [], []],
];
test.each(CASES)("%s", (_name, made, checks, openColumns, problems) => {
  expect(stateProblems(made, checks, openColumns)).toEqual(problems);
});

test.each<[string, string[] | null]>([
  ["CHECK ((state = ANY (ARRAY['a'::text, 'b'::text])))", ["a", "b"]],
  ["CHECK (((state IS NULL) OR (state = ANY (ARRAY['a'::text, 'b'::text]))))", ["a", "b"]],
  ["CHECK ((currency = 'USD'::text))", ["USD"]],
  [`CHECK (("trigger" = ANY (ARRAY['a'::text, 'it''s'::text])))`, ["a", "it's"]],
  [`CHECK ((agent ~ '^[a-z]+$'::text))`, null],
  ["CHECK (((length(label) >= 1) AND (length(label) <= 80)))", null],
  ["CHECK ((enabled = ANY (ARRAY[0, 1])))", null],
  ["CHECK (((kind = 'model'::text) OR (model = ''::text)))", null],
  ["CHECK ((state = other))", null],
])("the words of %s", (definition, words) => {
  expect(listedWords(definition)).toEqual(words);
});
