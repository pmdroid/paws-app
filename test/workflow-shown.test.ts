import { expect, test } from "bun:test";
import { z } from "zod";
import { contract } from "../src/plugins";
import { formOf, shownOf } from "../src/workflows/shown";

test("a plugin's field whose name every object has gets its name as the label", () => {
  const Odd = contract("odd@1", z.strictObject({ constructor: z.string() }) as never);
  const given = { ["constructor"]: "Ada" };
  expect(shownOf(Odd, given, { work: new Map(), hosts: [] }).parts).toMatchObject([
    { label: "Constructor", text: "Ada" },
  ]);
  expect(formOf(Odd, given, [])).toMatchObject({
    fields: [{ name: "constructor", schema: { title: "Constructor" } }],
  });
});
