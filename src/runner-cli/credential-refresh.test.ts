import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { onTmpfs } from "../runner-execution";
import { refreshAgentCredential } from "./credential-refresh";

const path = ".claude/.credentials.json";
const encode = (value: string) => Buffer.from(value).toString("base64");

test("the Claude CLI gets a private in-memory home and returns a renewal even when interrupted", async () => {
  const before = JSON.stringify({ claudeAiOauth: { refreshToken: "synthetic-old" } });
  const after = JSON.stringify({ claudeAiOauth: { refreshToken: "synthetic-new" } });
  let home = "";
  const result = await refreshAgentCredential(
    "/dev/shm",
    "claude",
    [{ path, data: encode(before) }],
    (argv, options) => {
      home = String(options.cwd);
      expect(onTmpfs(home)).toBe(true);
      expect(statSync(home).mode & 0o077).toBe(0);
      expect(options.env?.HOME).toBe(home);
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude"));
      expect(JSON.stringify({ argv, options })).not.toContain("synthetic");
      expect([options.stdin, options.stdout, options.stderr]).toEqual([
        "ignore",
        "ignore",
        "ignore",
      ]);
      const file = join(home, path);
      expect(statSync(file).mode & 0o077).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, after);
      return { exited: Promise.resolve(137) };
    },
  );
  expect(result).toEqual([{ path, data: encode(after) }]);
  expect(existsSync(home)).toBe(false);
});

test("a substituted refresh home cannot supply another account's credentials", async () => {
  const other = mkdtempSync("/dev/shm/other-account-");
  let moved = "";
  try {
    mkdirSync(join(other, ".claude"));
    writeFileSync(join(other, path), "unrelated");
    await expect(
      refreshAgentCredential(
        "/dev/shm",
        "claude",
        [{ path, data: encode("synthetic") }],
        (_, options) => {
          const home = String(options.cwd);
          moved = home + "-moved";
          renameSync(home, moved);
          symlinkSync(other, home);
          return { exited: Promise.resolve(0) };
        },
      ),
    ).rejects.toThrow();
    expect(moved).not.toBe("");
    expect(existsSync(join(moved, path))).toBe(false);
    expect(readFileSync(join(other, path), "utf8")).toBe("unrelated");
  } finally {
    rmSync(other, { recursive: true, force: true });
    if (moved) rmSync(moved, { recursive: true, force: true });
  }
});

test("a failed Claude refresh leaves no temporary home and cannot return a linked file", async () => {
  for (const link of [false, true]) {
    let home = "";
    await expect(
      refreshAgentCredential(
        "/dev/shm",
        "claude",
        [{ path, data: encode("synthetic") }],
        (_, options) => {
          home = String(options.cwd);
          if (!link) throw new Error("interrupted");
          const file = join(home, path);
          const other = join(home, "other");
          writeFileSync(other, "unrelated");
          unlinkSync(file);
          symlinkSync(other, file);
          return { exited: Promise.resolve(0) };
        },
      ),
    ).rejects.toThrow();
    expect(home).not.toBe("");
    expect(existsSync(home)).toBe(false);
  }
});
