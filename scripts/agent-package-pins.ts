import { join } from "node:path";
import { agents } from "../deploy/linux/agents.json";

/* Why: A new version of an agent's package starts from the programs that the runner package was tested with. */
const root = join(import.meta.dir, "..");
const { package: adapter, packages } = agents.codex;
const native = "@openai/codex";
const pin = (path: string) => {
  const { name, version, integrity } = packages.find((entry) => entry.path === path)!;
  return { name, version, integrity };
};
const pins = {
  adapter: pin(adapter),
  native: pin(native),
  platforms: {
    "linux-x64": pin(`${native}-linux-x64`),
    "linux-arm64": pin(`${native}-linux-arm64`),
  },
};
await Bun.write(
  join(root, "packages/plugin-codex/src/pins.json"),
  `${JSON.stringify(pins, null, 2)}\n`,
);
