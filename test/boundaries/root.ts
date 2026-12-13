import { readdirSync } from "node:fs";

/** Files under `src/` outside any module may import every module, so this list is every other file here. */
export default readdirSync(import.meta.dir)
  .filter((file) => file.endsWith(".ts") && file !== "root.ts")
  .map((file) => file.slice(0, -".ts".length));
