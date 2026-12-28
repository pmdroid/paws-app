import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boatArchive } from "./boat";

test("private controller files stay outside the guest's readable program bundle", async () => {
  const root = mkdtempSync(join(tmpdir(), "proof-archive-"));
  const extracted = join(root, "guest");
  const programs = ["claude-program", "codex-program"];
  const mask = process.umask(0o077);
  try {
    mkdirSync(extracted);
    writeFileSync(join(root, "enrollment.json"), "private");
    for (const program of programs) {
      const dir = join(root, program);
      mkdirSync(dir);
      for (const file of ["package.json", "bun.lock", ".env"]) writeFileSync(join(dir, file), "{}");
    }
    const file = await boatArchive(root);
    execFileSync("tar", ["--same-permissions", "-xzf", file, "-C", extracted]);
    expect(readdirSync(extracted)).not.toContain("enrollment.json");
    for (const program of programs) {
      const dir = join(extracted, program);
      expect(statSync(dir).mode & 0o007).toBe(0o005);
      expect(readdirSync(dir).sort()).toEqual(["bun.lock", "package.json"]);
      for (const name of readdirSync(dir))
        expect(statSync(join(dir, name)).mode & 0o007).toBe(0o004);
    }
    expect(statSync(join(extracted, "runner.js")).mode & 0o007).toBe(0o004);
  } finally {
    process.umask(mask);
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
