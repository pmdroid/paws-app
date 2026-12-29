import { runRunnerCli } from "./index";

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "runner") {
    console.error("usage: paws-runner runner <enroll|daemon|worker|vm-host> ...");
    process.exit(2);
  }
  process.exit(await runRunnerCli(args));
}
