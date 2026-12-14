import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRuntimePathInLoginShells } from "../src/runner-mise";

let root: string;
let home: string;
let tmp: string;
let runtimeBin: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "paws-login-profile-"));
  home = join(root, "home");
  tmp = join(root, "tmp");
  runtimeBin = join(root, "runtime", "bin");
  for (const path of [home, tmp, runtimeBin]) mkdirSync(path, { recursive: true });
  writeFileSync(join(runtimeBin, "bun"), "#!/bin/sh\n");
  chmodSync(join(runtimeBin, "bun"), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function loginShellAfterDebianProfile(script: string) {
  return spawnSync(
    "bash",
    [
      "--noprofile",
      "-c",
      `PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games; . "$HOME/.bash_profile"; ${script}`,
    ],
    { env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
}

test("a login shell finds the pinned runtime after /etc/profile resets PATH, then reads ~/.profile", () => {
  writeFileSync(join(home, ".profile"), "PROFILE_READ=yes\n");
  keepRuntimePathInLoginShells(home, tmp, [runtimeBin]);
  const shell = loginShellAfterDebianProfile('command -v bun; echo "$PROFILE_READ"');
  expect(shell.stdout.trim().split("\n")).toEqual([join(runtimeBin, "bun"), "yes"]);
});

test("each turn's login shells read that turn's runtime paths from its own temp folder", () => {
  keepRuntimePathInLoginShells(home, tmp, [runtimeBin]);
  const other = join(root, "other-tmp");
  mkdirSync(other);
  keepRuntimePathInLoginShells(home, other, [join(root, "other", "bin")]);
  const shell = loginShellAfterDebianProfile("command -v bun");
  expect(shell.stdout.trim()).toBe(join(runtimeBin, "bun"));
});

test("a .bash_profile the runner didn't write stays as it is", () => {
  writeFileSync(join(home, ".bash_profile"), "export MINE=1\n");
  keepRuntimePathInLoginShells(home, tmp, [runtimeBin]);
  expect(readFileSync(join(home, ".bash_profile"), "utf8")).toBe("export MINE=1\n");
});
