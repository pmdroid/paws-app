import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRuntimeBashEnv } from "../src/runner-mise";

let root: string;
let home: string;
let tmp: string;
let bin: string;

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "paws-bash-env-"));
  home = join(root, "home");
  tmp = join(root, ".paws", "runs", "exec-1", "tmp");
  bin = join(root, "runtime's bin");
  for (const path of [home, tmp, bin]) fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(bin, "bun"), "#!/bin/sh\n", { mode: 0o755 });
  // What Debian's /etc/profile does, from the account's own login file.
  fs.writeFileSync(
    join(home, ".bash_profile"),
    "PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games\nexport OWN_PROFILE=yes\n",
  );
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const file = () => join(tmp, ".paws-bash-env");

function bash(args: string[], script: string, PATH = "/usr/bin:/bin") {
  const env = { HOME: home, TMPDIR: tmp, BASH_ENV: file(), PATH };
  return spawnSync("bash", [...args, "-c", script], { env, encoding: "utf8" }).stdout.trim();
}

test("a login shell finds the pinned runtime after the login files reset PATH", () => {
  const profile = fs.readFileSync(join(home, ".bash_profile"), "utf8");
  expect(writeRuntimeBashEnv(root, file(), [bin])).toBe(true);
  expect(bash(["-l"], 'command -v bun; echo "$OWN_PROFILE"').split("\n")).toEqual([
    join(bin, "bun"),
    "yes",
  ]);
  expect(fs.readFileSync(join(home, ".bash_profile"), "utf8")).toBe(profile);
  expect(fs.statSync(file()).mode & 0o077).toBe(0);
});

test("a shell whose PATH already starts with the pins keeps it as it is", () => {
  writeRuntimeBashEnv(root, file(), [bin]);
  expect(bash([], 'echo "$PATH"', `${bin}:/usr/bin:/bin`)).toBe(`${bin}:/usr/bin:/bin`);
});

test("without pins nothing is written", () => {
  expect(writeRuntimeBashEnv(root, file(), [])).toBe(false);
  expect(fs.existsSync(file())).toBe(false);
});

test("a symlink planted at the file is replaced, not written through", () => {
  const victim = join(root, "victim");
  fs.writeFileSync(victim, "keep\n");
  fs.symlinkSync(victim, file());
  expect(writeRuntimeBashEnv(root, file(), [bin])).toBe(true);
  expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
  expect(fs.lstatSync(file()).isSymbolicLink()).toBe(false);
});

test("a temp folder reached through a symlink gets no file", () => {
  const other = join(root, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, join(root, "linked"));
  expect(writeRuntimeBashEnv(root, join(root, "linked", ".paws-bash-env"), [bin])).toBe(false);
  expect(fs.readdirSync(other)).toEqual([]);
});
