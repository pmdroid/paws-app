import { defineRule } from "@pmdroid/rulecheck";

export default defineRule({
  id: "comments/intent",
  kind: "syntax",
  paths: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"],
  selector: {
    language: "typescript",
    node: "comment",
    ignore: [
      { kind: "regex", value: "^/[/*] (Why|Security|Invariant): [^\\s*]" },
      {
        kind: "regex",
        value:
          "^//[ \\t]*(@ts-(expect-error|check)|oxlint-(disable-next-line|enable|disable)|oxfmt-ignore)\\b",
      },
      { kind: "regex", value: "^///[ \\t]*<reference |^/\\*[#@]__PURE__\\*/$" },
    ],
  },
  remediation:
    "Remove narration and JSDoc. For a necessary comment explain the decision or constraint with Why:, Security: or Invariant:.",
  fixtures: [
    { path: "src/x.ts", content: "// Increment i.\ni++;", expect: { line: 1, column: 1 } },
    { path: "src/x.ts", content: "/** A number. */\nlet i = 0;", expect: { line: 1, column: 1 } },
    { path: "src/x.ts", content: "let i = 0; // Counter", expect: { line: 1, column: 12 } },
    { path: "src/x.ts", content: "/** Why: JSDoc */", expect: { line: 1, column: 1 } },
    { path: "test/x.ts", content: "// Why: ", expect: { line: 1, column: 1 } },
    {
      path: "src/x.ts",
      content: "// Why: This driver uses one-based offsets.\ni++;",
      expect: null,
    },
    {
      path: "src/x.tsx",
      content: "/* Security: Do not expose tokens. */\nconst el = <span />;",
      expect: null,
    },
    {
      path: "src/x.ts",
      content: "// Invariant: Commit before publishing.\ncommit();",
      expect: null,
    },
    {
      path: "src/x.ts",
      content: "// oxlint-disable-next-line require-yield\nasync function* f() {}",
      expect: null,
    },
    { path: "src/x.ts", content: "// @ts-expect-error Invalid input\nf(0);", expect: null },
    { path: "src/x.ts", content: "const sample = '/** fixture */ // example';", expect: null },
    {
      path: "src/x.ts",
      content: "// Why: The API is one-based.\n// Add one.",
      expect: { line: 2, column: 1 },
    },
  ],
});
