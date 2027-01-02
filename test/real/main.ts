import { createWriteStream, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setJournalSink } from "../../src/core";
import { cleanUpAll } from "./clean-up";
import { keptPaws, linearCommand } from "./linear-command";
import { assertPortFree, openRealPaws } from "./paws";
import { realRuns } from "./runs";
import { realSettings } from "./settings";
import { vmAccount } from "./vm-account";
import { vmCommand } from "./vm-command";

const USAGE = `Usage: bun run verify:real <command> [--on boat|exe-dev]
  clean-up [--dry]        delete the VMs that stopped runs left behind
  vm [--agent scripted]   one VM's whole life
  issue                   one issue to its merge on a real VM, with no Linear or GitHub
  issue <case>            the same with trouble around its pull request: conflict, comments or
                          failed-check, or with -stuck after it, which ends as a question
  paws                    keep the test Paws open, to connect GitHub and Linear
  linear finished         one Linear issue, from Paws' start to its merge

Each command uses every VM provider that the settings name, or the one after --on.`;

const say = (line: string) => console.log(line);

async function main(args: string[]): Promise<boolean> {
  const at = args.indexOf("--on");
  const only = at < 0 ? undefined : (args[at + 1] ?? "");
  const command = args.filter((_, index) => at < 0 || (index !== at && index !== at + 1)).join(" ");
  const rest = /^issue (.+)$/.exec(command)?.[1];
  switch (rest ? "issue" : command) {
    case "clean-up":
    case "clean-up --dry": {
      const accounts = realSettings("provider", process.env, only).map((one) => vmAccount(one));
      return cleanUpAll(accounts, { dry: command.endsWith("--dry"), say });
    }
    case "vm":
    case "vm --agent scripted": {
      const agent = command !== "vm";
      return realRuns(
        realSettings("vm", process.env, only),
        (run) => vmCommand({ ...run, agent }),
        started(),
      );
    }
    case "issue": {
      const settings = realSettings("vm", process.env, only);
      // Why: The stand-ins bring much of the test code, and the hourly clean-up needs none of it.
      const { issueCommand } = await import("./issue-command");
      const { PULL_REQUEST_CASES } = await import("./pull-request-run");
      const names = Object.keys(PULL_REQUEST_CASES) as (keyof typeof PULL_REQUEST_CASES)[];
      const name = names.find((one) => one === rest) ?? null;
      if (rest && !name) throw new Error(USAGE);
      return realRuns(settings, (run) => issueCommand({ ...run, name }), started());
    }
    case "linear finished":
      return realRuns(realSettings("linear", process.env, only), linearCommand, started());
    case "paws": {
      // Why: Only the connections to GitHub and Linear matter here. Each run sets its own provider.
      const [settings] = realSettings("linear", process.env, only);
      assertPortFree();
      const paws = await openRealPaws(keptPaws(settings!));
      say(`The test Paws is open at ${paws.origin}. Press Ctrl+C when everything is connected.`);
      await new Promise((done) => process.once("SIGINT", done));
      await paws.stop();
      return true;
    }
    default:
      throw new Error(USAGE);
  }
}

/* Why: Paws' own log goes to a file, and Ctrl+C ends the runs by their own way out. */
function started() {
  const log = join(mkdtempSync(join(tmpdir(), "paws-real-log-")), "paws.log");
  const file = createWriteStream(log, { mode: 0o600 });
  setJournalSink((line) => void file.write(`${line}\n`));
  say(`Paws' own log: ${log}`);
  const stopped = new AbortController();
  const stop = () => stopped.abort(new Error("You stopped the run."));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return { say, signal: stopped.signal };
}

try {
  process.exit((await main(process.argv.slice(2))) ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
