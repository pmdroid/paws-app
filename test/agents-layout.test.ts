import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("the AGENTS.md Layout table lists its modules in alphabetical order", () => {
  const agents = readFileSync(join(import.meta.dir, "..", "AGENTS.md"), "utf8");
  const modules = [...agents.matchAll(/^\| `src\/([a-z0-9-]+)` /gm)].map((match) => match[1]!);
  expect(modules.length).toBeGreaterThan(50);
  expect(modules).toEqual(modules.toSorted());
});
