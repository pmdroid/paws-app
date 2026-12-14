import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const KNIP = join(import.meta.dir, "../node_modules/knip/bin/knip.js");

export interface KnipProductionResult {
  unused: string[];
  stale: string[];
}

export function checkKnipProduction(root: string): KnipProductionResult {
  const run = Bun.spawnSync(
    [
      process.execPath,
      KNIP,
      "--production",
      "--include",
      "files",
      "--reporter",
      "json",
      "--no-exit-code",
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0) throw new Error(`knip failed: ${run.stderr.toString()}`);
  const report = JSON.parse(run.stdout.toString()) as { issues: { files?: { name: string }[] }[] };
  const found = new Set(
    report.issues.flatMap((issue) => (issue.files ?? []).map((file) => file.name)),
  );
  const listPath = join(root, "knip.production.json");
  const ignored = existsSync(listPath)
    ? Object.keys(JSON.parse(readFileSync(listPath, "utf8")) as Record<string, string>)
    : [];
  return {
    unused: [...found].filter((path) => !ignored.includes(path)).sort(),
    stale: ignored.filter((path) => !found.has(path)).sort(),
  };
}

if (import.meta.main) {
  const { unused, stale } = checkKnipProduction(process.cwd());
  for (const path of unused)
    console.error(`No production entry point reaches ${path}. Check its callers or remove it.`);
  for (const path of stale)
    console.error(`${path} is no longer unused: remove it from knip.production.json.`);
  if (unused.length > 0 || stale.length > 0) process.exit(1);
  console.log("Production entry point coverage matches knip.production.json.");
}
