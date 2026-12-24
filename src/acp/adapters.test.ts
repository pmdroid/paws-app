import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { adapterBinPath, resolveAdapter } from "./adapters";
test("retired agent cannot start", () => {
  expect(() =>
    resolveAdapter("implementer", {}, undefined, undefined, { implementer: "grok" }),
  ).toThrow("Grok is no longer supported");
});
test("a runner release without bundled agents runs the installed agent launchers", () => {
  const base = mkdtempSync(join(tmpdir(), "paws-runner-base-"));
  const release = join(base, "releases", "1.2.3");
  mkdirSync(join(release, "node_modules"), { recursive: true });
  mkdirSync(join(base, "bin"));
  for (const name of ["claude-agent-acp", "codex-acp"])
    writeFileSync(join(base, "bin", name), "#!/bin/sh\n");
  expect(adapterBinPath("implementer", release, base)).toBe(join(base, "bin", "claude-agent-acp"));
  expect(adapterBinPath("reviewer", join(base, "current"), base)).toBe(
    join(base, "bin", "codex-acp"),
  );
  // A checkout keeps its own node_modules/.bin even on a host with installed launchers.
  const checkout = mkdtempSync(join(tmpdir(), "paws-checkout-"));
  expect(adapterBinPath("implementer", checkout, base)).toBe(
    join(checkout, "node_modules", ".bin", "claude-agent-acp"),
  );
});
