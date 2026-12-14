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
  tmp = join(root, "tmp");
  bin = join(root, "runtime's bin");
  for (const path of [home, tmp, bin]) fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(bin, "bun"), "#!/bin/sh\n", { mode: 0o755 });
  fs.writeFileSync(
    join(home, ".bash_profile"),
    "PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games\nexport OWN_PROFILE=yes\n",
  );
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function bash(file: string, args: string[], script: string, PATH = "/usr/bin:/bin") {
  const env = { HOME: home, TMPDIR: tmp, BASH_ENV: file, PATH };
  return spawnSync("bash", [...args, "-c", script], { env, encoding: "utf8" }).stdout.trim();
}

test("a login shell finds the pinned runtime after the login files reset PATH", () => {
  const profile = fs.readFileSync(join(home, ".bash_profile"), "utf8");
  const file = writeRuntimeBashEnv(tmp, [bin])!;
  expect(file.startsWith(join(tmp, ".paws-bash-env-"))).toBe(true);
  expect(bash(file, ["-l"], 'command -v bun; echo "$OWN_PROFILE"').split("\n")).toEqual([
    join(bin, "bun"),
    "yes",
  ]);
  expect(fs.readFileSync(join(home, ".bash_profile"), "utf8")).toBe(profile);
  expect(fs.statSync(file).mode & 0o077).toBe(0);
});

test("pins already first in PATH are not added again", () => {
  const file = writeRuntimeBashEnv(tmp, [bin])!;
  expect(bash(file, [], 'echo "$PATH"', `${bin}:/usr/bin:/bin`)).toBe(`${bin}:/usr/bin:/bin`);
});

test("without pins nothing is written", () => {
  expect(writeRuntimeBashEnv(tmp, [])).toBeUndefined();
  expect(fs.readdirSync(tmp)).toEqual([]);
});

test("each turn gets its own file, so overlapping turns never share one", () => {
  const first = writeRuntimeBashEnv(tmp, [bin])!;
  const second = writeRuntimeBashEnv(tmp, [bin])!;
  expect(first).not.toBe(second);
  fs.rmSync(first);
  expect(bash(second, ["-l"], "command -v bun")).toBe(join(bin, "bun"));
});

test("a temp folder that cannot take the file leaves shells as they were", () => {
  expect(writeRuntimeBashEnv(join(root, "missing"), [bin])).toBeUndefined();
});
