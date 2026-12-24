import { readdirSync } from "node:fs";

export default readdirSync(import.meta.dir)
  .filter((file) => file.endsWith(".ts") && file !== "root.ts")
  .map((file) => file.slice(0, -".ts".length));
