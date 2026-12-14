import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepRuntimePathInLoginShells } from "../src/runner-mise";

let root: string;
let home: string;
let tmp: string;
let runtimeBin: string;

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "paws-login-profile-"));
  home = join(root, "home");
  tmp = join(root, "tmp");
  runtimeBin = join(root, "runtime", "bin");
  for (const path of [home, tmp, runtimeBin]) fs.mkdirSync(path, { recursive: true });
  fs.writeFileSync(join(runtimeBin, "bun"), "#!/bin/sh\n");
  fs.chmodSync(join(runtimeBin, "bun"), 0o755);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function loginShellAfterDebianProfile(script: string, turnTmp = tmp) {
  return spawnSync(
    "bash",
    [
      "--noprofile",
      "-c",
      `PATH=/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games; . "$HOME/.bash_profile"; ${script}`,
    ],
    { env: { HOME: home, TMPDIR: turnTmp, PATH: "/usr/bin:/bin" }, encoding: "utf8" },
  );
}

test("a login shell finds the pinned runtime after /etc/profile resets PATH, then reads ~/.profile", () => {
  fs.writeFileSync(join(home, ".profile"), "PROFILE_READ=yes\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const shell = loginShellAfterDebianProfile('command -v bun; echo "$PROFILE_READ"');
  expect(shell.stdout.trim().split("\n")).toEqual([join(runtimeBin, "bun"), "yes"]);
});

test("each turn's login shells read that turn's runtime paths from its own temp folder", () => {
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const other = join(root, "other-tmp");
  fs.mkdirSync(other);
  keepRuntimePathInLoginShells(home, root, other, [join(root, "other", "bin")]);
  const shell = loginShellAfterDebianProfile("command -v bun");
  expect(shell.stdout.trim()).toBe(join(runtimeBin, "bun"));
});

test("a .bash_profile the runner didn't write stays as it is", () => {
  fs.writeFileSync(join(home, ".bash_profile"), "export MINE=1\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin])();
  expect(fs.readFileSync(join(home, ".bash_profile"), "utf8")).toBe("export MINE=1\n");
});

test("the turn's cleanup removes the profile it wrote, and a turn without one reads .bash_login", () => {
  fs.writeFileSync(join(home, ".bash_login"), "LOGIN_READ=yes\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin])();
  expect(fs.lstatSync(join(home, ".bash_profile"), { throwIfNoEntry: false })).toBeUndefined();
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const later = join(root, "later-tmp");
  fs.mkdirSync(later);
  const shell = loginShellAfterDebianProfile('echo "$PATH|${LOGIN_READ:-}"', later);
  expect(shell.stdout.trim()).toBe("/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games|yes");
});

test("a symlink planted at the runtime path file is replaced, not written through", () => {
  const victim = join(root, "victim");
  fs.writeFileSync(victim, "keep\n");
  fs.symlinkSync(victim, join(tmp, ".paws-runtime-path"));
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(fs.readFileSync(victim, "utf8")).toBe("keep\n");
  expect(fs.lstatSync(join(tmp, ".paws-runtime-path")).isSymbolicLink()).toBe(false);
  expect(loginShellAfterDebianProfile("command -v bun").stdout.trim()).toBe(
    join(runtimeBin, "bun"),
  );
});

test("a profile someone edited after the runner wrote it keeps the edits", () => {
  const cleanup = keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  fs.appendFileSync(join(home, ".bash_profile"), "export MINE=1\n");
  const edited = fs.readFileSync(join(home, ".bash_profile"), "utf8");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin])();
  cleanup();
  expect(fs.readFileSync(join(home, ".bash_profile"), "utf8")).toBe(edited);
});

test("the profile is readable by the other agent user, and an unreadable one doesn't stop the turn", () => {
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(fs.statSync(join(home, ".bash_profile")).mode & 0o777).toBe(0o644);
  fs.chmodSync(join(home, ".bash_profile"), 0o000);
  expect(() => keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin])).not.toThrow();
  fs.chmodSync(join(home, ".bash_profile"), 0o644);
});

test("a temp folder reached through a symlink gets no runtime paths", () => {
  const other = join(root, "other-execution");
  fs.mkdirSync(other);
  fs.symlinkSync(other, join(root, "linked"));
  keepRuntimePathInLoginShells(home, root, join(root, "linked"), [runtimeBin]);
  expect(
    fs.lstatSync(join(other, ".paws-runtime-path"), { throwIfNoEntry: false }),
  ).toBeUndefined();
});
