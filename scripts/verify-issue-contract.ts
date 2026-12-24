import { rmSync } from "node:fs";
import { throwawayEnvironment } from "./throwaway-environment";

// Each fixture owns its synthetic transport, including Jira's in-memory installation.
const adapters = new Map([
  ["fake", "issue-provider-contract"],
  ["linear", "issue-provider-contract"],
  ["jira", "issue-source-jira"],
]);

const [selected, ...rest] = process.argv.slice(2);
if (rest.length || (selected !== undefined && selected !== "--list" && !adapters.has(selected))) {
  console.error(`Usage: bun run verify:issue-contract [--list|${[...adapters.keys()].join("|")}]`);
  process.exit(2);
}
if (selected === "--list") {
  console.log([...adapters.keys()].join("\n"));
  process.exit(0);
}
for (const [name, file] of adapters) {
  if (selected && name !== selected) continue;
  const label = `issue contract / ${name}`;
  const { root, env } = throwawayEnvironment();
  try {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "--timeout=40000",
        "-t",
        label,
        `./test/${file}.test.ts`,
      ],
      { env, stdout: "inherit", stderr: "inherit" },
    );
    if (result.exitCode !== 0) {
      console.error(`Failed ${label}. See the failed checks above.`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
