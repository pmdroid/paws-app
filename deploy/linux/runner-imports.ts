import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const app = process.argv[2]!;
/* Why: Nothing imports these two by name. The network module builds the plugin's path, and the
 * browser check copies `child.ts` into a sandbox where only `playwright-core` is mounted.
 */
const entries = [
  "src/runner-cli/main.ts",
  "packages/plugin-tailscale/src/index.ts",
  "node_modules/playwright-core/index.js",
].map((name) => join(app, name));
const checked = new Set<string>();
const problems: string[] = [];

for (let pending = entries; pending.length > 0;) {
  for (const entry of pending) checked.add(entry);
  const missing = pending.filter((entry) => !existsSync(entry));
  problems.push(...missing.map((entry) => relative(app, entry) + " is missing"));
  if (missing.length > 0) break;
  const build = await Bun.build({
    entrypoints: pending,
    target: "bun",
    metafile: true,
    throw: false,
    /* Why: playwright-core loads these only for browsers that Paws doesn't start. */
    external: ["chromium-bidi", "chromium-bidi/*", "electron"],
  });
  if (!build.success) problems.push(...build.logs.map(String));
  const files = Object.keys(build.metafile?.inputs ?? {}).filter(
    (file) => !file.includes("node_modules"),
  );
  const started = new Set<string>();
  for (const name of files) {
    const path = fileURLToPath(new URL(name, "file://" + process.cwd() + "/"));
    const source = await Bun.file(path).text();
    for (const [, spec] of source.matchAll(/new URL\("(\.[^"]+\.ts)", import\.meta\.url\)/g))
      started.add(join(dirname(path), spec!));
  }
  pending = [...started].filter((entry) => !checked.has(entry));
}

if (problems.length === 0) {
  await import(join(app, "src/runner-cli/index.ts")).catch((error) => problems.push(String(error)));
}
if (problems.length > 0) {
  console.error(problems.slice(0, 20).join("\n"));
  process.exit(1);
}
console.log(
  [...checked]
    .map((entry) => relative(app, entry))
    .sort()
    .join("\n"),
);
process.exit(0);
