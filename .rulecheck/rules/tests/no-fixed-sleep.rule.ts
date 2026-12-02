import { defineRule } from "@pmdroid/rulecheck";

export default defineRule({
  id: "tests/no-fixed-sleep",
  kind: "text",
  paths: ["test/**/*.test.ts"],
  pattern: { kind: "regex", value: "\\b(?:await\\s+sleep|Bun\\.sleep)\\s*\\(" },
  remediation:
    "Wait for a completion signal (a promise, a fake's recorded call, or waitFor from test/wait-for.ts), never a fixed sleep.",
  fixtures: [
    { path: "test/example.test.ts", content: "await sleep(50);", expect: { line: 1, column: 1 } },
    {
      path: "test/nested/example.test.ts",
      content: "await Bun.sleep(50);",
      expect: { line: 1, column: 7 },
    },
    { path: "test/example.test.ts", content: "await waitFor(() => finished);", expect: null },
    { path: "scripts/example.test.ts", content: "await Bun.sleep(50);", expect: null },
  ],
});
