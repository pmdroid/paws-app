import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { WAIT_REASONS, WORK_ITEM_STATES } from "../src/core";
import { SHIPPED_FLOW } from "../src/issue-flows";
import listed from "./words-by-state.json";

/* Invariant: A number in words-by-state.json only goes down. Most of them still go: src/loop/session-progress.ts,
 * src/outside-requests/projection.ts and src/dashboard/src/client show the status of src/item-phase instead.
 */
const ROOT = join(import.meta.dir, "..");
const GLOB = new Bun.Glob("{src,packages}/**/*.{ts,tsx}");

/* Invariant: The one status words how work is going. A step brings its own words, and Paws words the waits that no step can. */
const WORDED = ["src/item-phase/", "src/workflows/own-steps.ts", "src/core/waits.ts"];
/* Why: A Closeout check has states of its own, and a fixture of the dashboard shows what Paws may send. */
const OTHER = ["src/closeout-spec/", "src/dashboard/test/", "src/dashboard/dist/"];

/* Invariant: The steps as a workflow names them, and as the plan in the tracker does until that plan goes. */
const STEPS = [
  ...Object.values(SHIPPED_FLOW.steps).flatMap(({ use }) => [use, use.slice("paws/".length)]),
  ...["implementing", "fixing", "verifying", "publishing", "waiting_ci", "merging"],
];
const NAMES = new Set<string>([...WORK_ITEM_STATES, ...Object.keys(WAIT_REASONS), ...STEPS]);
/* Why: A runner, a VM, a check, a plugin and a setting use these names too, so alone they say nothing about work. */
const SHARED = new Set<string>([
  ...["running", "failed", "paused", "completed", "cancelled", "manual", "queued", "planning"],
  ...["recovering", "review", "project", "workspace", "plugin", "policy", "flow", "slot", "cap"],
  ...[
    "closeout",
    "merge",
    "ci",
    "dependencies",
    "overlap",
    "blocked",
    "capacity",
    "offline",
    "fixing",
  ],
]);
const ABOUT_WORK =
  /(?:^|[^a-z])(?:item|issue|work|record|wait|hold|held|phase|step)\w*(?:\.\w+)*$|^(?:state|reason|phase)$/i;

/* Invariant: A sentence, or a label with a capital. Class names and markup are neither. */
function isText(value: string): boolean {
  return (
    !/^\W?</.test(value) &&
    !/(?:^|\s)[a-z0-9:]+-[a-z0-9[]/.test(value) &&
    /^[A-Z][a-z]|\p{L}[.,:;’']? \p{L}/u.test(value.trim())
  );
}

// Why: The parser's nodes are read by their `type` alone.
// oxlint-disable-next-line typescript/no-explicit-any
type Node = any;

/* Invariant: The texts that a branch or an entry gives, and not those of a call in it, such as an error or a log line. */
function texts(node: Node): [at: number, text: string][] {
  switch (node?.type) {
    case "Literal":
    case "JSXText":
      return typeof node.value === "string" && isText(node.value)
        ? [[node.start, node.value.trim()]]
        : [];
    case "TemplateLiteral": {
      const text = node.quasis.map((part: Node) => part.value.cooked).join("…");
      return [
        ...(isText(text) ? [[node.start, text] as [number, string]] : []),
        ...node.expressions.flatMap(texts),
      ];
    }
    case "ConditionalExpression":
    case "IfStatement":
      return [node.consequent, node.alternate].flatMap(texts);
    case "LogicalExpression":
    case "BinaryExpression":
      return node.operator === "+" || node.type === "LogicalExpression"
        ? [node.left, node.right].flatMap(texts)
        : [];
    case "ObjectExpression":
      return node.properties.flatMap((entry: Node) => texts(entry.value));
    case "ArrayExpression":
      return node.elements.flatMap(texts);
    case "BlockStatement":
    case "ArrowFunctionExpression":
      return [node.body].flat().flatMap(texts);
    case "JSXElement":
    case "JSXFragment":
      return node.children.flatMap(texts);
    case "ReturnStatement":
      return texts(node.argument);
    case "AssignmentExpression":
      return texts(node.right);
    case "JSXExpressionContainer":
    case "ExpressionStatement":
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      return texts(node.expression);
    default:
      return [];
  }
}

function textsByState(path: string, source: string): string[] {
  const found = new Map<number, string>();
  const add = (node: Node) => {
    for (const [at, text] of texts(node)) found.set(at, text);
  };
  const about = (names: readonly string[], subject?: Node) =>
    names.some((name) => NAMES.has(name) && !SHARED.has(name)) ||
    (names.some((name) => NAMES.has(name)) &&
      subject !== undefined &&
      ABOUT_WORK.test(source.slice(subject.start, subject.end).replaceAll("?.", ".")));
  const byState = (chosen: Node): boolean => {
    switch (chosen?.type) {
      case "BinaryExpression":
        return (
          /^[!=]==?$/.test(chosen.operator) &&
          (about([chosen.right.value], chosen.left) || about([chosen.left.value], chosen.right))
        );
      case "LogicalExpression":
        return byState(chosen.left) || byState(chosen.right);
      case "UnaryExpression":
        return byState(chosen.argument);
      case "ParenthesizedExpression":
        return byState(chosen.expression);
      case "CallExpression":
        return (
          chosen.callee.property?.name === "includes" &&
          chosen.callee.object.type === "ArrayExpression" &&
          about(
            chosen.callee.object.elements.map((name: Node) => name?.value),
            chosen.arguments[0],
          )
        );
      default:
        return false;
    }
  };
  const branch = (node: Node) => {
    if (byState(node.test)) add(node);
  };
  new Visitor({
    ObjectExpression({ properties }: Node) {
      const nameOf = ({ key }: Node) => key?.name ?? key?.value;
      const entries = properties.filter(
        (entry: Node) => !entry.computed && NAMES.has(nameOf(entry)),
      );
      if (
        (entries.length > 1 || entries.length === properties.length) &&
        (entries.length > 2 || about(entries.map(nameOf)))
      )
        for (const { value } of entries) add(value);
    },
    SwitchStatement({ cases, discriminant }: Node) {
      const named = cases.filter((entry: Node) => NAMES.has(entry.test?.value));
      if (
        about(
          named.map((entry: Node) => entry.test.value),
          discriminant,
        )
      )
        for (const { consequent } of named) consequent.forEach(add);
    },
    ConditionalExpression: branch,
    IfStatement: branch,
    LogicalExpression(node: Node) {
      if (node.operator === "&&" && byState(node.left)) add(node.right);
    },
  }).visit(parseSync(path, source).program);
  return [...found.values()];
}

function violations(
  found: ReadonlyMap<string, readonly string[]>,
  allowed: Readonly<Record<string, number>>,
): string[] {
  return [
    ...[...found]
      .filter(([path, said]) => said.length > (allowed[path] ?? 0))
      .map(
        ([path, said]) =>
          `${path} words ${said.length} texts by the state of work, ${allowed[path] ?? 0} allowed: show the status of src/item-phase instead, or give the step a state with its line (${said.join(" | ")})`,
      ),
    ...Object.keys(allowed)
      .filter((path) => !found.has(path))
      .map((path) => `${path} words nothing by state any more: remove it from words-by-state.json`),
  ];
}

const isRead = (path: string) =>
  !/\.test\.tsx?$|\.d\.ts$|(^|\/)(node_modules|dist)\//.test(path) &&
  ![...WORDED, ...OTHER].some((place) => path.startsWith(place));

test("no file gains a text that is chosen by an item state, a wait reason or a step", () => {
  const found = new Map<string, readonly string[]>();
  for (const path of [...GLOB.scanSync({ cwd: ROOT })].sort()) {
    if (!isRead(path)) continue;
    const said = textsByState(path, readFileSync(join(ROOT, path), "utf8"));
    if (said.length > 0) found.set(path, said);
  }
  expect(violations(found, listed)).toEqual([]);
});

const NEW_TEXTS = {
  "a table by state": `const LINES = { running: "Agent works", merge_queue: "Waits to merge" };`,
  "a table by wait": `const line = { review_unreadable: "GitHub is silent" }[reason];`,
  "a table by step": `const TITLES = { "paws/closeout": "Check it" };`,
  "a switch": `switch (item.state) { case "running": return "Agent works"; }`,
  "a choice": `const line = item.state === "failed" ? "It broke" : "";`,
  "an if": `if (state !== "running") { return \`\${key} sits still\`; }`,
  "a list": `const line = ["queued", "paused"].includes(record.state) ? "Not yet" : null;`,
  "a page": `const Row = () => <p>{work.state === "verifying" && <b>Checks run</b>}</p>;`,
};

test.each(Object.entries(NEW_TEXTS))(
  "%s is found, and fails for a file with no number",
  (_, source) => {
    const said = textsByState("src/new.tsx", source);
    expect(said.length).toBeGreaterThan(0);
    expect(violations(new Map([["src/new.tsx", said]]), {})).toHaveLength(1);
  },
);

test("a file that is listed fails with one text more, and once it has none left", () => {
  const source = (count: number) =>
    Array.from(
      { length: count },
      (_, at) => `f(item.state === "running" ? "Text ${at}" : "");`,
    ).join("\n");
  const check = (count: number) =>
    violations(new Map([["src/a.ts", textsByState("src/a.ts", source(count))]]), { "src/a.ts": 2 });
  expect([1, 2, 3].map((count) => check(count).length)).toEqual([0, 0, 1]);
  expect(violations(new Map(), { "src/a.ts": 2 })).toHaveLength(1);
});

test("a state of a runner, a class name, an error and a code are no text about work", () => {
  for (const source of [
    `const label = runner.state === "paused" ? "Paused" : "Online";`,
    `const tone = { running: "text-green bg-soft", verifying: "text-blue bg-soft" };`,
    `if (item.state === "running") throw new Error("It runs already");`,
    `const next = { running: "verifying", verifying: "merge_queue" };`,
  ])
    expect(textsByState("src/a.ts", source)).toEqual([]);
});
