import { expect, test } from "bun:test";
import { resolveAdapter } from "../acp";

test("keeps an explicit adapter override and does not search PATH", () => {
  expect(
    resolveAdapter("implementer", { PAWS_CLAUDE_ACP: "/opt/claude-agent-acp --verbose" }),
  ).toEqual({
    command: "/opt/claude-agent-acp",
    args: ["--verbose"],
  });
  expect(resolveAdapter("reviewer", {}, { command: "/tmp/codex-acp", args: ["--flag"] })).toEqual({
    command: "/tmp/codex-acp",
    args: ["--flag"],
  });
});
