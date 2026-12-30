import { expect, test } from "bun:test";

test("the runner installer installs the coding agents from their plugins' lockfiles", async () => {
  const child = Bun.spawn(
    [
      "python3",
      "-I",
      "-B",
      new URL("local/linux-release-test.py", import.meta.url).pathname,
      new URL("../deploy/linux/release.py", import.meta.url).pathname,
      "AgentInstallation",
      "AgentPinMaintenance",
    ],
    {
      env: { PATH: "/usr/bin:/bin", LANG: "C", PAWS_TEST_BUN: process.execPath },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(stdout + stderr).not.toContain("skipped");
  expect(stderr).toMatch(/Ran 14 tests[\s\S]*\nOK\n?$/);
  expect(code).toBe(0);
}, 90_000);

test("the agents are pinned by their plugins' lockfiles, not by package.json", async () => {
  const pkg = await Bun.file(new URL("../package.json", import.meta.url)).json();
  const packages = {
    claude: ["@agentclientprotocol/claude-agent-acp", "@anthropic-ai/claude-agent-sdk-linux"],
    codex: ["@agentclientprotocol/codex-acp", "@openai/codex-linux"],
    opencode: ["@opencode/cli-linux", "@opencode/cli-linux"],
  };
  for (const [agent, [name, native]] of Object.entries(packages)) {
    const lockfile = await Bun.file(
      new URL(`../packages/plugin-${agent}/src/agent.lock`, import.meta.url),
    ).text();
    const locked = Object.keys((Bun.JSONC.parse(lockfile) as { packages: object }).packages);
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })).not.toContain(name!);
    for (const start of [name!, `${native}-x64`, `${native}-arm64`])
      expect(locked.some((entry) => entry.startsWith(start))).toBe(true);
  }
});
