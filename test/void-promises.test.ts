import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";

function isHandler(argument: { type: string; name?: unknown } | undefined): boolean {
  if (!argument || argument.type === "SpreadElement" || argument.type === "Literal") return false;
  return !(argument.type === "Identifier" && argument.name === "undefined");
}

function voidCalls(file: string, source: string): string[] {
  const parsed = parseSync(file, source);
  expect(parsed.errors).toEqual([]);
  const locations: string[] = [];
  new Visitor({
    UnaryExpression(node) {
      if (node.operator !== "void" || node.argument.type !== "CallExpression") return;
      const call = node.argument;
      const callee = call.callee;
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        ((callee.property.name === "catch" && isHandler(call.arguments[0])) ||
          (callee.property.name === "then" && isHandler(call.arguments[1])))
      )
        return;
      const before = source.slice(0, node.start);
      locations.push(
        `${file}:${before.split("\n").length}:${node.start - before.lastIndexOf("\n")}`,
      );
    },
  }).visit(parsed.program);
  return locations;
}

function violations(actual: Map<string, string[]>, baseline: Map<string, number>): string[] {
  const errors: string[] = [];
  for (const file of new Set([...actual.keys(), ...baseline.keys()])) {
    const locations = actual.get(file) ?? [];
    const count = baseline.get(file) ?? 0;
    if (locations.length > count)
      errors.push(
        ...locations.map(
          (location) => `${location}: handle the promise (catch and journal) instead of void`,
        ),
      );
    if (locations.length < count)
      errors.push(`${file}: lower the baseline from ${count} to ${locations.length}`);
  }
  return errors;
}

test("new void calls fail with a location; rejection handlers are allowed", () => {
  const check = (source: string) =>
    violations(new Map([["fixture.ts", voidCalls("fixture.ts", source)]]), new Map());
  expect(check("\nvoid call();")).toEqual([
    "fixture.ts:2:1: handle the promise (catch and journal) instead of void",
  ]);
  expect(check("void call().catch(log); void call().then(ok, log);")).toEqual([]);
  expect(check("void call().then(ok); void call().catch();")).toHaveLength(2);
  expect(check("void call().catch(undefined); void call().then(ok, undefined);")).toHaveLength(2);
  expect(check('const text = "void call()"; void 0;')).toEqual([]);
});

test("removed void calls require lowering the baseline", () => {
  expect(violations(new Map(), new Map([["fixture.ts", 1]]))).toEqual([
    "fixture.ts: lower the baseline from 1 to 0",
  ]);
});

const sources = (root: string, folder: string) =>
  readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .map((file) => `${folder}/${file}`)
    .sort();

test("void calls stay at or below the baseline with reductions recorded", () => {
  const root = new URL("../", import.meta.url).pathname;
  const actual = new Map<string, string[]>();
  for (const path of ["src", "packages"].flatMap((folder) => sources(root, folder))) {
    if (
      !path.endsWith(".ts") ||
      /\/(?:tests?|node_modules)\//.test(path) ||
      path.endsWith(".test.ts") ||
      path.startsWith("src/dashboard/src/client/")
    )
      continue;
    const locations = voidCalls(path, readFileSync(join(root, path), "utf8"));
    if (locations.length) actual.set(path, locations);
  }
  const baseline = new Map(
    readFileSync(new URL("./void-promises-baseline.txt", import.meta.url), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line): [string, number] => {
        const [file, count] = line.split(" ");
        return [file!, Number(count)];
      }),
  );
  expect(violations(actual, baseline)).toEqual([]);
});
