import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { distinctWorkspaceRepositoriesSteps } from "../../../src/db";
import { allowWork, install, open, ownPlugin } from "../../real/paws";
import { scriptedAgent, scriptedProgram } from "../../real/scripted-agent";
import { connectStandIn } from "../../real/stand-ins";
import type { ProofContext } from "../harness";
import { gitForGitHub, gitHubOverFetch } from "./github-over-fetch";
import { onlyGitHub } from "./standalone-agent";
import { lookNow } from "./standalone-github";
import { machineEnv, spaced } from "./standalone-paws";
import { startVmHost, type PawsAddresses } from "./standalone-vms";

type Code = Pick<ProofContext, "github" | "origin">;
type Options = { env?: Record<string, string>; tick?: () => Promise<unknown> };

/* Why: A Paws with the scripted agent and one computer for its VMs, all in the proof's process. Only
 * GitHub answers from outside.
 */
export async function withScriptedPaws(
  code: Code,
  { env, tick }: Options,
  work: (world: {
    paws: Awaited<ReturnType<typeof open>>;
    failures: unknown[];
    repositories: string[];
    refused: string[];
    wait(): Promise<void>;
  }) => Promise<void>,
  timeLimitMs: number,
): Promise<void> {
  const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
  mkdirSync(root, { mode: 0o700 });
  const github = gitHubOverFetch(code, root);
  const realGit = gitForGitHub(root, code.origin);
  const refused: string[] = [];
  const online = onlyGitHub(github, refused);
  const closers: (() => Promise<unknown>)[] = [];
  try {
    const home = join(root, "paws");
    const { plugins } = scriptedAgent({ run: async () => "" });
    await install(home, [ownPlugin("github"), ...plugins]);
    const paws = await open({ ...machineEnv(root, home, process.env.PATH!), ...env });
    closers.push(paws.stop);
    await connectStandIn(paws, github.fields);
    await allowWork(paws, ["scripted"]);
    const offered = await paws.send("/api/runners/enrollments", {
      ...{ name: "Home server", kind: "vm_host" },
    });
    const launch = { command: process.execPath, args: scriptedProgram().args };
    const host = await startVmHost({
      ...{ root, token: offered.token, paws: offered.config as PawsAddresses },
      steps: () => [],
      programs: () => ({ launch }),
    });
    closers.unshift(host.stop);
    const { runners } = await paws.send("/api/runners");
    const machine = runners.find(({ name }: { name: string }) => name === "Home server");
    await paws.send(`/api/runners/${machine.id}/status`, { status: "active" });
    const repositories = await paws.store.run(distinctWorkspaceRepositoriesSteps);
    const look = spaced(() => lookNow(paws.store));
    const until = Date.now() + timeLimitMs;
    await work({
      ...{ paws, repositories, refused, failures: host.failures },
      async wait() {
        if (Date.now() > until) throw new Error("The proof's time is over.");
        await look();
        await tick?.();
        await Bun.sleep(500);
      },
    });
  } finally {
    try {
      for (const close of closers) await close();
    } finally {
      online();
      realGit();
      await github.stop();
    }
  }
}
