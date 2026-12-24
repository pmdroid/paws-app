import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AREAS, filesOf } from "../test/areas";

const [name, ...rest] = process.argv.slice(2);
const patterns = name !== undefined && Object.hasOwn(AREAS, name) ? AREAS[name] : undefined;
if (patterns === undefined) {
  if (name !== undefined) console.error(`There is no test area "${name}".`);
  console.log(`Test areas: ${Object.keys(AREAS).join(", ")}`);
  process.exit(name === undefined ? 0 : 1);
}
const root = join(import.meta.dir, "..");
const files = filesOf(patterns, readdirSync(join(root, "test")).sort());
const run = Bun.spawn(["bun", "run", "test", ...files.map((file) => `./test/${file}`), ...rest], {
  cwd: root,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await run.exited);
