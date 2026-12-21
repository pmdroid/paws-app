import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { expect, test } from "bun:test";
import { resolveAdapter } from "../acp";

const root = join(import.meta.dir, "../..");

test("resolves both pinned adapters from node_modules/.bin", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const name of ["@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp"]) {
    const installed = JSON.parse(
      readFileSync(join(root, "node_modules", name, "package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.dependencies[name]).toBe(installed.version);
  }

  const implementer = resolveAdapter("implementer", {}, undefined, root);
  const reviewer = resolveAdapter("reviewer", {}, undefined, root);
  expect(implementer.args).toEqual([]);
  expect(reviewer.args).toEqual([]);
  expect(isAbsolute(implementer.command)).toBe(true);
  expect(isAbsolute(reviewer.command)).toBe(true);
  expect(implementer.command.endsWith("/node_modules/.bin/claude-agent-acp")).toBe(true);
  expect(reviewer.command.endsWith("/node_modules/.bin/codex-acp")).toBe(true);
  expect(implementer.command).not.toBe("claude-agent-acp");
  expect(reviewer.command).not.toBe("codex-acp");
  expect(existsSync(implementer.command)).toBe(true);
  expect(existsSync(reviewer.command)).toBe(true);
});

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
