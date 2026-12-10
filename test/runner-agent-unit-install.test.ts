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
  expect(await releaseTests("AgentUnit")).toMatch(/Ran 4 tests[\s\S]*\nOK\n?$/);
});

test("the agent execution service has private temporary directories", () => {
  const unit = readFileSync(
    new URL("../deploy/linux/paws-agent@.service", import.meta.url),
    "utf8",
  );
  const service = unit.split("[Service]\n")[1]?.split(/^\[/m)[0];
  expect(service).toMatch(/^PrivateTmp=yes$/m);
});

test("the agent sweep uses the worker sandbox and agent identity", () => {
  const read = (name: string) =>
    readFileSync(new URL(`../deploy/linux/${name}@.service`, import.meta.url), "utf8").split("\n");
  const sweep = read("paws-agent-sweep");
  expect(sweep).toContain("User=paws-agent");
  const sandbox =
    /^(Group|UMask|PrivateTmp|NoNewPrivileges|CapabilityBoundingSet|KillMode|KillSignal|SendSIGKILL)=/;
  for (const line of read("paws-agent")) if (sandbox.test(line)) expect(sweep).toContain(line);
});

test("an install names paws-agent only where the host config has no agent user", async () => {
  expect(await releaseTests("AgentUserDefault")).toMatch(/Ran 4 tests[\s\S]*\nOK\n?$/);
});

test("with agents as paws-agent an install hands their state to paws-agent once, and with runner leaves it", async () => {
  expect(await releaseTests("AgentStateHandover")).toMatch(/Ran 3 tests[\s\S]*\nOK\n?$/);
});

test("the agent user can chmod its handed-over state (root only, skipped elsewhere)", async () => {
  expect(await releaseTests("AgentStateHandoverAsAgent", true)).toMatch(
    /Ran 1 test[\s\S]*\nOK( \(skipped=1\))?\n?$/,
  );
});

test("the polkit rule lets paws-runner start, stop and reset agent units and nothing else", () => {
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
  const decide = (
    user: string,
    verb: string,
    unit: string,
    id = "org.freedesktop.systemd1.manage-units",
  ) => rules[0]!({ id, lookup: (name) => ({ verb, unit })[name] }, { user });
  expect(decide("paws-runner", "start", "paws-agent-sweep@docker.service")).toBe("yes");
  expect(decide("paws-runner", "start", "paws-agent-sweep@go-build.service")).toBe("yes");
  expect(decide("paws-runner", "start", "paws-agent-sweep@mise.service")).toBeUndefined();
  expect(decide("paws-runner", "start", "paws-agent-sweep@..service")).toBeUndefined();
  const execution = "paws-agent@01K00000000000000000000000.service";
  expect(decide("paws-runner", "start", execution)).toBe("yes");
  expect(decide("paws-runner", "stop", execution)).toBe("yes");
  expect(decide("paws-runner", "reset-failed", execution)).toBe("yes");
  expect(decide("paws-agent", "reset-failed", execution)).toBeUndefined();
  expect(decide("paws-runner", "reset-failed", "paws-runner.service")).toBeUndefined();
  expect(decide("paws-runner", "restart", execution)).toBeUndefined();
  expect(decide("paws-runner", "start", "paws-runner.service")).toBeUndefined();
  expect(decide("paws-runner", "start", "paws-agent@x.service")).toBeUndefined();
  expect(decide("paws-runner", "start", "paws-docker.service")).toBeUndefined();
  expect(decide("paws-agent", "start", execution)).toBeUndefined();
  expect(
    decide("paws-runner", "start", execution, "org.freedesktop.systemd1.manage-unit-files"),
  ).toBeUndefined();
});

test("personal runner packages reconcile through the installer with fake apt and dpkg", async () => {
  expect(await releaseTests("RunnerPackages")).toMatch(/Ran 2 tests[\s\S]*\nOK\n?$/);
});
