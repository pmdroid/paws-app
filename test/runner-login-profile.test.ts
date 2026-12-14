import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  appendFileSync,
  statSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  writeFileSync(join(home, ".profile"), "PROFILE_READ=yes\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const shell = loginShellAfterDebianProfile('command -v bun; echo "$PROFILE_READ"');
  expect(shell.stdout.trim().split("\n")).toEqual([join(runtimeBin, "bun"), "yes"]);
});

test("each turn's login shells read that turn's runtime paths from its own temp folder", () => {
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const other = join(root, "other-tmp");
  mkdirSync(other);
  keepRuntimePathInLoginShells(home, root, other, [join(root, "other", "bin")]);
  const shell = loginShellAfterDebianProfile("command -v bun");
  expect(shell.stdout.trim()).toBe(join(runtimeBin, "bun"));
});

test("a .bash_profile the runner didn't write stays as it is", () => {
  writeFileSync(join(home, ".bash_profile"), "export MINE=1\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(readFileSync(join(home, ".bash_profile"), "utf8")).toBe("export MINE=1\n");
});

test("a later turn without pins starts login shells as bash would without the profile", () => {
  writeFileSync(join(home, ".bash_login"), "LOGIN_READ=yes\n");
  writeFileSync(join(home, ".profile"), "PROFILE_READ=yes\n");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  const later = join(root, "later-tmp");
  mkdirSync(later);
  const shell = loginShellAfterDebianProfile(
    'echo "$PATH|${LOGIN_READ:-}|${PROFILE_READ:-}"',
    later,
  );
  expect(shell.stdout.trim()).toBe("/usr/local/bin:/usr/bin:/bin:/usr/local/games:/usr/games|yes|");
});

test("a symlink planted at the runtime path file is replaced, not written through", () => {
  const victim = join(root, "victim");
  writeFileSync(victim, "keep\n");
  symlinkSync(victim, join(tmp, ".paws-runtime-path"));
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(readFileSync(victim, "utf8")).toBe("keep\n");
  expect(lstatSync(join(tmp, ".paws-runtime-path")).isSymbolicLink()).toBe(false);
  expect(loginShellAfterDebianProfile("command -v bun").stdout.trim()).toBe(
    join(runtimeBin, "bun"),
  );
});

test("a profile someone edited after the runner wrote it keeps the edits", () => {
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  appendFileSync(join(home, ".bash_profile"), "export MINE=1\n");
  const edited = readFileSync(join(home, ".bash_profile"), "utf8");
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(readFileSync(join(home, ".bash_profile"), "utf8")).toBe(edited);
});

test("the profile is readable by the other agent user, and an unreadable one doesn't stop the turn", () => {
  keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin]);
  expect(statSync(join(home, ".bash_profile")).mode & 0o777).toBe(0o644);
  chmodSync(join(home, ".bash_profile"), 0o000);
  expect(() => keepRuntimePathInLoginShells(home, root, tmp, [runtimeBin])).not.toThrow();
  chmodSync(join(home, ".bash_profile"), 0o644);
});

test("a temp folder reached through a symlink gets no runtime paths", () => {
  const other = join(root, "other-execution");
  mkdirSync(other);
  symlinkSync(other, join(root, "linked"));
  keepRuntimePathInLoginShells(home, root, join(root, "linked"), [runtimeBin]);
  expect(lstatSync(join(other, ".paws-runtime-path"), { throwIfNoEntry: false })).toBeUndefined();
});
