import { defineRule } from "@pmdroid/rulecheck";

export default defineRule({
  id: "comments/python-intent",
  kind: "syntax",
  paths: ["**/*.py", "**/*.pyi"],
  selector: {
    language: "python",
    node: "comment",
    ignore: [
      { kind: "regex", value: "^# (Why|Security|Invariant): \\S" },
      { kind: "regex", value: "^#(!| (type: ignore|noqa|fmt:|ruff:|coding[:=]))" },
    ],
  },
  remediation:
    "Remove narration. Explain only non-obvious decisions, security constraints or safety conditions with Why:, Security: or Invariant:.",
  fixtures: [
    { path: "test/x.py", content: "n += 1  # increment", expect: { line: 1, column: 9 } },
    {
      path: "deploy/x.py",
      content: "# Security: Drop privileges before executing user code.",
      expect: null,
    },
    { path: "test/x.py", content: "#!/usr/bin/python3\ns = '# fixture'", expect: null },
  ],
});
