import { createWriteStream, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setJournalSink } from "../../src/core";
import { boatAccount } from "./boat";
import { cleanUp } from "./clean-up";
import { keptPaws, linearCommand } from "./linear-command";
import { assertPortFree, openRealPaws } from "./paws";
import { realSettings } from "./settings";
import { runSteps, type Steps, type Wait } from "./steps";
import { vmCommand } from "./vm-command";

const RUN_WITHIN_MS = 30 * 60_000;
const USAGE = `Usage: bun run verify:real <command>
  clean-up [--dry]        delete the VMs that stopped runs left behind
  vm [--agent scripted]   one VM's whole life
  issue                   one issue to its merge on a real VM, with no Linear or GitHub
  paws                    keep the test Paws open, to connect GitHub and Linear
  linear finished         one Linear issue, from Paws' start to its merge`;

const say = (line: string) => console.log(line);

async function main(command: string): Promise<boolean> {
  switch (command) {
    case "clean-up":
    case "clean-up --dry": {
      const settings = realSettings("boat", process.env);
      const { failed } = await cleanUp({
        boat: boatAccount(settings),
        account: settings.PAWS_REAL_BOAT_ACCOUNT,
        dry: command.endsWith("--dry"),
        say,
      });
      return failed === 0;
    }
    case "vm":
    case "vm --agent scripted": {
      const settings = realSettings("vm", process.env);
      const agent = command !== "vm";
      return realRun(settings, (run) => vmCommand({ ...run, settings, agent }));
    }
    case "issue": {
      const settings = realSettings("vm", process.env);
      // Why: The stand-ins bring much of the test code, and the hourly clean-up needs none of it.
      const { issueCommand } = await import("./issue-command");
      return realRun(settings, (run) => issueCommand({ ...run, settings }));
    }
    case "linear finished": {
      const settings = realSettings("linear", process.env);
      return realRun(settings, (run) => linearCommand({ ...run, settings }));
    }
    case "paws": {
      const settings = realSettings("linear", process.env);
      assertPortFree();
      const paws = await openRealPaws(keptPaws(settings));
      say(`The test Paws is open at ${paws.origin}. Press Ctrl+C when everything is connected.`);
      await new Promise((done) => process.once("SIGINT", done));
      await paws.stop();
      return true;
    }
    default:
      throw new Error(USAGE);
  }
}

/* Invariant: A run ends after 30 minutes or Ctrl+C by throwing at its next wait, so its own cleaning
 * up still happens.
 */
async function realRun(
  settings: Record<string, string>,
  work: (run: { steps: Steps; say: typeof say; wait: Wait }) => Promise<void>,
): Promise<boolean> {
  const log = join(mkdtempSync(join(tmpdir(), "paws-real-log-")), "paws.log");
  const file = createWriteStream(log, { mode: 0o600 });
  setJournalSink((line) => void file.write(`${line}\n`));
  say(`Paws' own log: ${log}`);
  const keys = Object.entries(settings).filter(([name]) => /_(KEY|SECRET)$/.test(name));
  const steps = runSteps(
    say,
    keys.map(([, value]) => value),
  );
  const stopped = new AbortController();
  const stop = (reason: string) => stopped.abort(new Error(reason));
  const interrupted = () => stop("You stopped the run.");
  const deadline = setTimeout(() => stop("The run took longer than 30 minutes."), RUN_WITHIN_MS);
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  const wait: Wait = async (ms) => {
    await delay(ms, undefined, { signal: stopped.signal }).catch(() => {
      throw stopped.signal.reason;
    });
  };
  let problem: string | undefined;
  try {
    await work({ steps, say, wait });
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(deadline);
  }
  const ok = problem === undefined;
  // Why: A problem between two steps has no line of its own yet.
  if (!ok && steps.steps.every((step) => step.ok)) say(`failed  ${steps.clean(problem)}`);
  say(JSON.stringify({ ok, steps: steps.steps }));
  return ok;
}

try {
  process.exit((await main(process.argv.slice(2).join(" "))) ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
