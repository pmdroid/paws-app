import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { tempHome } from "./helpers";

async function paws(args: string[]) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts", ...args], {
    cwd: resolve(import.meta.dir, ".."),
    env: { PATH: process.env.PATH, PAWS_HOME: tempHome(), TMPDIR: process.env.TMPDIR },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

let helpRun: ReturnType<typeof paws> | undefined;
const pawsHelp = () => (helpRun ??= paws(["--help"]));

test("--help lists the commands and no GitHub login or logout", async () => {
  const help = await pawsHelp();
  expect(help.code).toBe(0);
  expect(help.stdout).toContain("paws install secrets");
  expect(help.stdout).toContain("docs/github-app.md");
  expect(help.stdout).not.toContain("login github");
  expect(help.stdout).not.toContain("logout");
});

test("paws login github and paws logout no longer exist", async () => {
  const login = await paws(["login", "github"]);
  expect(login.code).toBe(1);
  expect(login.stderr).toContain("usage: paws login slack");
  expect(login.stderr).not.toContain("login github");
  const logout = await paws(["logout"]);
  expect(logout.code).toBe(1);
  expect(logout.stderr).toContain("Unknown option logout.");
});

test("--no-tunnel from an older systemd unit is accepted and ignored", async () => {
  const started = await paws(["--no-tunnel", "bogus"]);
  expect(started.code).toBe(1);
  expect(started.stderr).toContain("Unknown option bogus.");
  expect(started.stderr).not.toContain("Unknown option --no-tunnel.");
});

test.each([
  ["evidence migrate"],
  ["db check"],
  ["review-score"],
  ["probes collect acme/widgets"],
  ["doctor"],
])("paws %s exits with general usage", async (command) => {
  const help = await pawsHelp();
  const rejected = await paws(command.split(" "));
  expect(rejected.code).toBe(1);
  expect(rejected.stderr).toContain(help.stdout.trim());
  expect(help.stdout).not.toContain(command.split(" ").slice(0, 2).join(" "));
});

test.each(["install", "install --yes"])("paws %s exits with general usage", async (command) => {
  const help = await pawsHelp();
  const rejected = await paws(command.split(" "));
  expect(rejected.code).toBe(1);
  expect(rejected.stderr).toContain(help.stdout.trim());
});

test("paws install secrets still runs", async () => {
  const secrets = await paws(["install", "secrets", "extra"]);
  expect(secrets.code).toBe(1);
  expect(secrets.stderr).toContain("usage: paws install secrets");
});
