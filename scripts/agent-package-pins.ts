import { join } from "node:path";
import { agents } from "../deploy/linux/agents.json";

/* Why: A new version of an agent's package starts from the programs that the runner package was tested with. */
const natives = { claude: "@anthropic-ai/claude-agent-sdk", codex: "@openai/codex" };

for (const agent of ["claude", "codex"] as const) {
  const { package: adapter, packages } = agents[agent];
  const native = natives[agent];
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
    join(import.meta.dir, `../packages/plugin-${agent}/src/pins.json`),
    `${JSON.stringify(pins, null, 2)}\n`,
  );
}
