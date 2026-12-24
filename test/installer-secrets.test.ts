import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLayout, pawsPaths, readExeDevToken } from "../src/config";
import { saveSecret } from "../src/credentials";
import {
  BROWSER_SETUP_LINE,
  defaultEnvFile,
  GITHUB_SIGN_IN_BROWSER_SETUP_LINE,
  runSecretsStep,
  SETUP_LINK_HINT,
} from "../src/installer";
import { setupLink } from "../src/onboarding";

let home: string;

beforeEach(() => {
  home = join(mkdtempSync(join(tmpdir(), "paws-installer-")), ".paws");
  ensureLayout(pawsPaths(home));
});

afterEach(() => rmSync(join(home, ".."), { recursive: true, force: true }));

function run(
  publicUrl: string | null = "https://paws.example.ts.net/",
  signIn: "linear" | "github" = "linear",
): {
  stdout: string;
} {
  let stdout = "";
  runSecretsStep({
    home,
    prompter: { say: (text) => (stdout += `${text}\n`) },
    publicUrl,
    signIn,
  });
  return { stdout };
}

test("no credential is asked and the setup link and browser line are printed", async () => {
  const secrets = pawsPaths(home).secretsDir;
  await saveSecret(join(secrets, "setup-token"), "token-4711");
  const { stdout } = run();
  expect(stdout).toBe(
    [
      "Public URL: https://paws.example.ts.net",
      "https://paws.example.ts.net/setup?token=token-4711",
      BROWSER_SETUP_LINE,
      "",
    ].join("\n"),
  );
  expect(stdout).toContain(setupLink(secrets, "https://paws.example.ts.net"));
  expect(stdout).not.toContain("[not set]");
});

test("with GitHub sign-in it names no Linear step and prints the GitHub sign-in callback", async () => {
  const secrets = pawsPaths(home).secretsDir;
  await saveSecret(join(secrets, "setup-token"), "token-4711");
  const before = readdirSync(secrets).sort();
  const { stdout } = run("https://paws.example.ts.net/", "github");
  expect(stdout).toBe(
    [
      "Public URL: https://paws.example.ts.net",
      "https://paws.example.ts.net/setup?token=token-4711",
      GITHUB_SIGN_IN_BROWSER_SETUP_LINE,
      "GitHub sign-in callback URL: https://paws.example.ts.net/auth/github/callback",
      "",
    ].join("\n"),
  );
  expect(stdout.toLowerCase()).not.toContain("linear");
  expect(readdirSync(secrets).sort()).toEqual(before);
});

test("with GitHub sign-in and no public URL the callback names the variable to prefix", () => {
  const { stdout } = run(null, "github");
  expect(stdout).toContain("GitHub sign-in callback URL: <PAWS_PUBLIC_URL>/auth/github/callback");
  expect(stdout.toLowerCase()).not.toContain("linear");
});

test("without a setup token it says to start Paws and creates none", () => {
  const { stdout } = run(null);
  expect(stdout).toContain("Public URL: not set");
  expect(stdout).toContain(SETUP_LINK_HINT);
  expect(stdout).not.toContain("Setup is complete.");
  expect(readdirSync(pawsPaths(home).secretsDir)).not.toContain("setup-token");
});

test("secrets already on disk stay as they are", async () => {
  const path = join(pawsPaths(home).secretsDir, "exe-dev-token");
  await saveSecret(path, "exe-dev-token-ee4");
  const before = readFileSync(path, "utf8");
  run();
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(readExeDevToken(home)).toBe("exe-dev-token-ee4");
});

test("the default env file is the user unit's EnvironmentFile", () => {
  const user = join(home, "..", "user");
  expect(defaultEnvFile({ HOME: user, PAWS_HOME: home })).toBe(join(home, "https.env"));
  const unitDir = join(user, ".config", "systemd", "user");
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, "paws.service"), "[Service]\nEnvironmentFile=/srv/paws/https.env\n");
  expect(defaultEnvFile({ HOME: user, PAWS_HOME: home })).toBe("/srv/paws/https.env");
});

async function cli(envFile: string): Promise<string> {
  const script = `import { runInstallCli } from ${JSON.stringify(join(import.meta.dir, "../src/installer"))};
    process.exit(await runInstallCli(["secrets", "--env-file", ${JSON.stringify(envFile)}], {}));`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { PATH: process.env.PATH },
    stdin: "ignore",
  });
  expect(await child.exited).toBe(0);
  return new Response(child.stdout).text();
}

test("install secrets with stdin closed reads --env-file and leaves its bytes unchanged", async () => {
  const envFile = join(home, "..", "https.env");
  const text = `PAWS_HOME=${home}\nPAWS_PUBLIC_URL="https://paws.example.ts.net/"\n# kept`;
  writeFileSync(envFile, text);
  const missing = await cli(envFile);
  expect(missing).toBe(
    `Public URL: https://paws.example.ts.net\n${SETUP_LINK_HINT}\n${BROWSER_SETUP_LINE}\n`,
  );
  await saveSecret(join(pawsPaths(home).secretsDir, "setup-token"), "token-4711");
  const link = "https://paws.example.ts.net/setup?token=token-4711";
  expect(await cli(envFile)).toBe(missing.replace(SETUP_LINK_HINT, link));
  expect(readFileSync(envFile, "utf8")).toBe(text);
});

test("install secrets reads PAWS_SIGN_IN=github from --env-file", async () => {
  const envFile = join(home, "..", "https.env");
  writeFileSync(
    envFile,
    `PAWS_HOME=${home}\nPAWS_PUBLIC_URL=https://paws.example.ts.net\nPAWS_SIGN_IN=github\n`,
  );
  await saveSecret(join(pawsPaths(home).secretsDir, "setup-token"), "token-4711");
  expect(await cli(envFile)).toBe(
    [
      "Public URL: https://paws.example.ts.net",
      "https://paws.example.ts.net/setup?token=token-4711",
      GITHUB_SIGN_IN_BROWSER_SETUP_LINE,
      "GitHub sign-in callback URL: https://paws.example.ts.net/auth/github/callback",
      "",
    ].join("\n"),
  );
});
