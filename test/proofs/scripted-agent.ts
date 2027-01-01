import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { distinctWorkspaceRepositoriesSteps } from "../../src/db";
import { linearRun } from "../real/linear-run";
import { allowWork, install, open, ownPlugin } from "../real/paws";
import { scriptedAgent, scriptedProgram } from "../real/scripted-agent";
import { connectStandIn, repositoryFiles, standInServices } from "../real/stand-ins";
import { runSteps } from "../real/steps";
import { gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import { onlyGitHub, PRICES } from "./fixtures/standalone-agent";
import { lookNow } from "./fixtures/standalone-github";
import { machineEnv, spaced } from "./fixtures/standalone-paws";
import { startVmHost, type PawsAddresses } from "./fixtures/standalone-vms";
import type { Proof } from "./harness";

export default {
  covers: ["test/real/**", "src/runner-runtime/**", "src/acp/**"],
  summary:
    "The agent and the repository of the real test runs work with Paws: the scripted agent calls a tool of Paws, writes the run's file and commits it, and the pull request is merged without a second try",
  files: repositoryFiles,
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const github = gitHubOverFetch(proof, root);
    const realGit = gitForGitHub(root, proof.origin);
    const refused: string[] = [];
    const online = onlyGitHub(github, refused);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const home = join(root, "paws");
      const { plugins } = scriptedAgent({ run: async () => "" });
      await install(home, [ownPlugin("github"), ...plugins]);
      const paws = await open(machineEnv(root, home, process.env.PATH!));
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
      proof.expect(
        "Paws works in one repository",
        repositories.join() === "acme/widgets",
        repositories,
      );
      const look = spaced(() => lookNow(paws.store));
      const until = Date.now() + 120_000;
      const steps = runSteps(() => {});
      await linearRun({
        ...{ runId: "run1", store: paws.store, steps, say: () => {} },
        ...standInServices(paws, proof),
        account: {
          title: "Boat",
          vmName: (id) => id,
          vm: async () => null,
          vms: async () => [],
          remove: async () => {},
        },
        network: { remove: async () => {} },
        async wait() {
          if (Date.now() > until) throw new Error("The proof's time is over.");
          await look();
          await Bun.sleep(500);
        },
      }).catch(() => {});
      for (const { name, ok, problem } of steps.steps) proof.expect(name, ok, problem);
      proof.expect("the run went through every step", steps.steps.length === 10, steps.steps);
      proof.expect("no part of the computer failed", host.failures.length === 0, host.failures);
      proof.expect(
        "nothing else outside this computer was asked for, except prices",
        refused.every((url) => PRICES.includes(url)),
        [...new Set(refused)],
      );
    } finally {
      try {
        for (const close of closers) await close();
      } finally {
        online();
        realGit();
        await github.stop();
      }
    }
  },
} satisfies Proof;
