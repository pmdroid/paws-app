import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { distinctWorkspaceRepositoriesSteps } from "../../src/db";
import { setupLink } from "../../src/onboarding";
import { runPluginCli } from "../../src/plugin-packages";
import { startWorkFromIssue } from "../../src/work-start";
import { migratedHome, withHomeStore } from "../helpers";
import { issue } from "../issue-flow-world";
import { publicRepository } from "../real/github";
import { linearRun } from "../real/linear-run";
import { scriptedAgent, scriptedProgram } from "../real/scripted-agent";
import { runSteps } from "../real/steps";
import { gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import { onlyGitHub, PRICES } from "./fixtures/standalone-agent";
import { connectGitHub, openWithGitHub, PUBLIC } from "./fixtures/standalone-github";
import { machineEnv, spaced } from "./fixtures/standalone-paws";
import { startVmHost, type PawsAddresses } from "./fixtures/standalone-vms";
import type { Proof } from "./harness";

const REPOSITORY = resolve(import.meta.dir, "../real/repository");
const repositoryFiles = Object.fromEntries(
  (readdirSync(REPOSITORY, { recursive: true }) as string[])
    .filter((path) => statSync(join(REPOSITORY, path)).isFile())
    .map((path) => [path, readFileSync(join(REPOSITORY, path), "utf8")]),
);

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
      const home = await migratedHome(join(root, "paws"));
      const problems: string[] = [];
      const { plugins } = scriptedAgent({ run: async () => "" });
      const installed = await withHomeStore(home, (store) =>
        runPluginCli(
          ["install", resolve(import.meta.dir, "../../packages/plugin-github"), ...plugins],
          () => {},
          (text) => void problems.push(text),
          async () => ({ store, close: async () => {}, secretsDir: join(home, "secrets") }),
        ),
      );
      proof.expect("Paws installs the agent and its account", installed === 0, problems);
      const paws = await openWithGitHub({
        ...machineEnv(root, home, process.env.PATH!),
        PAWS_SIGN_IN: "github",
        PAWS_PUBLIC_DASHBOARD: "1",
        PAWS_PUBLIC_TLS: "proxy",
        PAWS_PUBLIC_URL: PUBLIC,
      });
      closers.push(paws.stop);
      const link = new URL(setupLink(join(home, "secrets"), PUBLIC));
      const admin = await paws.signIn(link.pathname + link.search, github.fields);
      await connectGitHub(paws, admin.workspaceId);
      const accounts = "/api/runners/agent-accounts";
      const account = await paws.send(accounts, { agent: "scripted" });
      await paws.send(`${accounts}/${account.id}/token`, { token: "scripted" }, "PUT");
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
      await paws.send("/api/settings/issue-vm/grants", {
        ...{ memberUserId: admin.userId, limit: 1, endsAt: Date.now() + 86_400_000 },
      });
      const repositories = await paws.store.run(distinctWorkspaceRepositoriesSteps);
      proof.expect(
        "Paws works in one repository",
        repositories.join() === "acme/widgets",
        repositories,
      );
      const look = spaced(paws.look);
      const until = Date.now() + 120_000;
      const steps = runSteps(() => {});
      await linearRun({
        ...{ runId: "run1", store: paws.store, steps, say: () => {} },
        linear: {
          async start({ title, description }) {
            const work = issue("ACME-1", { owner: admin });
            await startWorkFromIssue(paws.store, {
              ...work,
              brief: { key: "ACME-1", title, description, labels: [] },
            });
            return work.issue.externalId;
          },
          result: async () => ({ state: "completed", sessions: ["complete"] }),
          remove: async () => {},
        },
        github: publicRepository("acme/widgets", async (url) => {
          const { pathname, search } = new URL(url);
          const file = /\/contents\/(.+)$/.exec(pathname)?.[1];
          if (file)
            return new Response(
              Bun.spawnSync(["git", "-C", proof.origin, "show", `main:${file}`]).stdout,
            );
          const { body } = await proof.github.client.request({
            ...{ method: "GET", path: pathname + search, token: "ghs_public", body: undefined },
          });
          return Response.json(body);
        }),
        boat: { vm: async () => null, runnerVms: async () => [], remove: async () => {} },
        network: { remove: async () => {} },
        async wait() {
          if (Date.now() > until) throw new Error("The proof's time is over.");
          await look();
          await Bun.sleep(500);
        },
      }).catch(() => {});
      for (const { name, ok, problem } of steps.steps) proof.expect(name, ok, problem);
      proof.expect("the run went through every step", steps.steps.length === 11, steps.steps);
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
