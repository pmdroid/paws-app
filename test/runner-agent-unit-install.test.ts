import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

async function releaseTests(name: string, skips = false) {
  const child = Bun.spawn(
    [
      "python3",
      "-I",
      "-B",
      new URL("local/linux-release-test.py", import.meta.url).pathname,
      new URL("../deploy/linux/release.py", import.meta.url).pathname,
      name,
    ],
    { env: { PATH: "/usr/bin:/bin", LANG: "C" }, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!skips) expect(stdout + stderr).not.toContain("skipped");
  expect(code).toBe(0);
  return stderr;
}

test("the installer ships the agent unit, its polkit rule and its environment directory", async () => {
  expect(await releaseTests("AgentUnit")).toMatch(/Ran 6 tests[\s\S]*\nOK\n?$/);
});

test("a VM host gets no agent units and loses old ones, and an issue VM gets them all", async () => {
  expect(await releaseTests("RunnerRoles")).toMatch(/Ran 8 tests[\s\S]*\nOK\n?$/);
});

test("the agent execution service has private temporary directories", () => {
  const unit = readFileSync(
    new URL("../deploy/linux/paws-agent@.service", import.meta.url),
    "utf8",
  );
  const service = unit.split("[Service]\n")[1]?.split(/^\[/m)[0];
  expect(service).toMatch(/^PrivateTmp=yes$/m);
});

test("an update takes out host settings that this release does not read", async () => {
  expect(await releaseTests("RunnerSettings")).toMatch(/Ran 3 tests[\s\S]*\nOK\n?$/);
});

test("an update gives the agent folders to paws-runner once and follows no link", async () => {
  expect(await releaseTests("AgentStateTakeover")).toMatch(/Ran 7 tests[\s\S]*\nOK\n?$/);
});

test("the runner can delete what the former agent account left (root only, skipped elsewhere)", async () => {
  expect(await releaseTests("AgentStateTakeoverAsRoot", true)).toMatch(
    /Ran 1 test[\s\S]*\nOK( \(skipped=1\))?\n?$/,
  );
});

test("the polkit rule lets an agent start, stop and reset turns and nothing else", () => {
  const rules: ((
    action: { id: string; lookup(name: string): string | undefined },
    subject: { user: string },
  ) => unknown)[] = [];
  const polkit = {
    Result: { YES: "yes" },
    addRule: (rule: (typeof rules)[number]) => rules.push(rule),
  };
  new Function(
    "polkit",
    readFileSync(new URL("../deploy/linux/paws-runner.polkit", import.meta.url), "utf8"),
  )(polkit);
  expect(rules).toHaveLength(1);
  const decide = (
    verb: string | undefined,
    unit: string | undefined,
    user = "paws-runner",
    id = "org.freedesktop.systemd1.manage-units",
  ) => rules[0]!({ id, lookup: (name) => ({ verb, unit })[name] }, { user });
  const execution = "paws-agent@01K00000000000000000000000.service";
  for (const verb of ["start", "stop", "reset-failed"]) expect(decide(verb, execution)).toBe("yes");
  for (const verb of ["restart", "reload", "kill", "set-property", "enable", "", undefined])
    expect(decide(verb, execution)).toBeUndefined();
  for (const user of ["paws-agent", "nobody"])
    expect(decide("start", execution, user)).toBeUndefined();
  for (const id of ["manage-unit-files", "reload-daemon", "set-environment"])
    expect(
      decide("start", execution, "paws-runner", `org.freedesktop.systemd1.${id}`),
    ).toBeUndefined();
  for (const id of ["org.freedesktop.policykit.exec", "org.freedesktop.login1.set-self-linger"])
    expect(decide("start", execution, "paws-runner", id)).toBeUndefined();
  for (const unit of [
    "paws-runner.service",
    "paws-runner-agents.service",
    "paws-runner-packages.service",
    "paws-issue-vm@01K00000000000000000000000-1-2-4.service",
    "paws-issue-vm-network@1.service",
    "paws-issue-vm-network.service",
    "paws-agent@x.service",
    "paws-agent@.service",
    "paws-agent@01K00000000000000000000000.socket",
    `${execution}\n`,
    `x${execution}`,
    "run-r01K00000000000000000000000.service",
    "docker.service",
    undefined,
  ])
    expect(decide("start", unit)).toBeUndefined();
});

test("personal runner packages reconcile through the installer with fake apt and dpkg", async () => {
  expect(await releaseTests("RunnerPackages")).toMatch(/Ran 2 tests[\s\S]*\nOK\n?$/);
});
