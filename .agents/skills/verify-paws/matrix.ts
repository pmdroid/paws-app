import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../..");
const matrix = readFileSync(resolve(import.meta.dir, "matrix.md"), "utf8");

export const rows = matrix
  .split("\n")
  .filter((line) => line.startsWith("|"))
  .map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );

export const families = rows.filter(([id]) => /^F\d+$/.test(id!));

export function checksFor(ids: string[]) {
  const tests = new Set<string>();
  const proofs = new Set<string>();
  for (const id of ids) {
    const row = families.find(([key]) => key === id);
    if (!row) throw new Error(`Unknown workflow ${id}`);
    for (const link of row[3]!.split(", ")) {
      const match = /^\[([\w.-]+)\]\(\.\.\/\.\.\/\.\.\/((?:test|src)\/(?:[\w-]+\/)*\1\.ts)\)$/.exec(
        link,
      );
      if (!match) throw new Error(`${id} has an invalid check link: ${link}`);
      const [, name, path] = match;
      if (!statSync(resolve(root, path!)).isFile()) throw new Error(`${id} needs ${path}`);
      if (path!.endsWith(".test.ts")) tests.add(path!);
      else if (path === `test/proofs/${name}.ts` && name !== "harness") proofs.add(name!);
      else throw new Error(`${id} links to a non-runnable check: ${path}`);
    }
  }
  return { tests: [...tests], proofs: [...proofs] };
}

if (import.meta.main) {
  const ids = process.argv.slice(2);
  if (!ids.length)
    throw new Error("Usage: bun --no-env-file .agents/skills/verify-paws/matrix.ts F07 F09");
  const { tests, proofs } = checksFor(ids);
  for (const [command, names] of [
    [["test", "--timeout=20000", "--no-orphans"], tests],
    [["scripts/verify-proof.ts"], proofs],
  ] as const) {
    if (!names.length) continue;
    console.log(`Running ${command[0]} for ${ids.join(", ")}: ${names.join(", ")}`);
    const child = Bun.spawn([process.execPath, "--no-env-file", ...command, ...names], {
      cwd: root,
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await child.exited) !== 0) process.exitCode = 1;
  }
}
