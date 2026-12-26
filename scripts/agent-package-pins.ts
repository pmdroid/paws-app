import { join } from "node:path";
import { agents } from "../deploy/linux/agents.json";

/* Why: A new version of an agent's package starts from the programs that the runner package was tested with. */
const natives = {
  claude: "@anthropic-ai/claude-agent-sdk",
  codex: "@openai/codex",
  opencode: "@opencode/cli",
};

for (const agent of ["claude", "codex", "opencode"] as const) {
  const { package: adapter, packages, ...entry } = agents[agent];
  const native = natives[agent];
  const pins = packages
    .filter(({ path }) => path === adapter || path === native || path.startsWith(`${native}-`))
    .map(({ name, version, integrity }) => ({ name, version, integrity }));
  await Bun.write(
    join(import.meta.dir, `../packages/plugin-${agent}/src/pins.json`),
    `${JSON.stringify({ adapter, version: entry.version, native, packages: pins }, null, 2)}\n`,
  );
}
