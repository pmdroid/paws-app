import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureLayout, pawsPaths } from "./paths";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

test("the layout creates tmpDir with mode 0700", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-home-"));
  homes.push(home);
  const paths = pawsPaths(home);
  ensureLayout(paths);
  expect(paths.tmpDir).toBe(join(home, "tmp"));
  expect(statSync(paths.tmpDir).mode & 0o777).toBe(0o700);
});

test("Paws keeps no local mirrors, so startup leaves repos absent", () => {
  const home = mkdtempSync(join(tmpdir(), "paws-home-"));
  homes.push(home);
  const paths = pawsPaths(home);
  ensureLayout(paths);
  expect(existsSync(paths.reposDir)).toBe(false);
});
