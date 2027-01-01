import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  getWorkItemSteps,
  listOpenQuestions,
  listWorkItems,
  pluginPackagesSteps,
} from "../../src/db";
import { setupLink } from "../../src/onboarding";
import { agentsYaml } from "../fixture-agents";
import { migratedHome, withHomeStore } from "../helpers";
import { runPluginCli } from "../../src/plugin-packages";
import { gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import {
  connectGitHub,
  openWithGitHub,
  PUBLIC,
  type OpenedWithGitHub,
} from "./fixtures/standalone-github";
import { machineEnv, spaced, waitCalmly } from "./fixtures/standalone-paws";
import { addMachine, AGENTS, onlyGitHub, PACKAGES, PRICES } from "./fixtures/standalone-agent";
import type { Proof } from "./harness";

const GITHUB = "@pmdroid/paws-plugin-github";

export default {
  covers: [
    "packages/plugin-anthropic/src/**",
    "packages/plugin-claude/src/**",
    "packages/plugin-codex/src/**",
    "packages/plugin-github/src/**",
    "packages/plugin-opencode/src/**",
    "src/plugin-packages/**",
    "src/plugins/**",
    "src/loop/workspace-agent.ts",
    "test/proofs/fixtures/github-over-fetch.ts",
    "test/proofs/fixtures/standalone-github.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "Paws starts with no plugin. Its first admin signs in with GitHub. With the GitHub plugin installed and Paws restarted, the admin connects a repository and saves work, which waits. Paws installs the reviewer that paws.yaml names and its provider. The admin installs another agent's package and its provider's, and without a restart that agent's work on the same item is merged",
  // Why: The proof's fake model provider signs in only Claude and the sample agent.
  files: { ".agents/paws.yaml": agentsYaml(AGENTS) },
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
      const env: Record<string, string> = {
        ...machineEnv(root, home, process.env.PATH!),
        PAWS_SIGN_IN: "github",
        PAWS_PUBLIC_DASHBOARD: "1",
        PAWS_PUBLIC_TLS: "proxy",
        PAWS_PUBLIC_URL: PUBLIC,
      };
      const empty = await openWithGitHub(env);
      closers.push(empty.stop);
      const link = new URL(setupLink(join(home, "secrets"), PUBLIC));
      const admin = await empty.signIn(link.pathname + link.search, github.fields);
      const entered = await empty.send("/api/auth/session");
      const { codeHost } = (await empty.send("/api/setup")).plugins;
      const listed = (await empty.send("/api/settings/plugin-packages")).available;
      const offered = listed.some(({ package: name }: { package: string }) => name === GITHUB);
      const connecting = await empty.ask("/api/workspaces/repository-setup", { method: "POST" });
      proof.expect(
        "the first admin of an empty Paws gets in and is asked to install the GitHub plugin",
        entered.setup.complete && codeHost === "missing" && offered && !connecting.ok,
        { setup: entered.setup, codeHost, offered, connecting: connecting.status },
      );
      await empty.stop();
      closers.shift();
      const said: string[] = [];
      const say = (line: string) => void said.push(line);
      const added = await withHomeStore(home, (store) =>
        runPluginCli(
          ["install", join(import.meta.dir, "../../packages/plugin-github")],
          say,
          say,
          async () => ({
            store,
            close: async () => {},
            secretsDir: join(home, "secrets"),
          }),
        ),
      );
      proof.expect("paws plugin install takes the GitHub plugin", added === 0, said);

      const first = await openWithGitHub(env);
      closers.push(first.stop);
      await first.signIn("/auth/github");
      await connectGitHub(first, admin.workspaceId);
      const { itemId } = await first.send("/api/work", {
        ...{ clientToken: "first", title: "Count widgets per shelf", acceptanceCriteria: "" },
        brief: "Write the shelf count to widgets.txt.",
        ...{ repository: "acme/widgets" },
      });
      const itemOf = async (paws: OpenedWithGitHub) =>
        (await paws.store.run((q) => getWorkItemSteps(q, itemId)))!;
      const askedOf = async (paws: OpenedWithGitHub) =>
        (await listOpenQuestions(paws.store)).find((asks) => asks.itemId === itemId);
      const lookFirst = spaced(first.look);
      await waitCalmly(proof, "Paws asks about the missing agent", async () => {
        await lookFirst();
        return (await askedOf(first)) !== undefined;
      });
      const { state: saved, currentRunId } = await itemOf(first);
      const asked = await askedOf(first);
      const before = {
        asks: asked?.body.includes(
          "names sample-agent as the implementer, and that agent isn't installed",
        ),
        saved,
        currentRunId,
      };
      proof.expect(
        "work saved in a Paws without an agent waits and names the missing one",
        Bun.deepEquals(before, {
          ...{ asks: true, saved: "queued", currentRunId: null },
        }),
        before,
      );

      const own = (await first.store.run(pluginPackagesSteps)).map(({ pluginId }) => pluginId);
      proof.expect(
        "Paws installs its own agent that paws.yaml names, with the provider it needs",
        own.includes("claude") && own.includes("anthropic") && !own.includes("sample-agent"),
        own,
      );

      for (const { package: name, version } of PACKAGES)
        await first.send("/api/settings/plugin-packages", { package: name, version });
      const { plugins } = await first.send("/api/settings/plugin-packages");
      const started = plugins.filter(({ package: name }: { package: string }) =>
        PACKAGES.some((entry) => entry.package === name),
      );
      proof.expect(
        "the installed agent and its provider run without a restart",
        started.length === 2 &&
          started.every(({ state }: { state: string }) => state === "running"),
        started,
      );
      const host = await addMachine(first, root, admin.userId, closers);
      const look = spaced(first.look);
      await waitCalmly(
        proof,
        "the work is merged",
        async () => {
          await look();
          return ["merged", "failed", "manual", "cancelled"].includes((await itemOf(first)).state);
        },
        150_000,
      );
      const { state } = await itemOf(first);
      const items = (await listWorkItems(first.store)).length;
      proof.expect(
        "the saved work is merged, and no other work was made",
        state === "merged" && items === 1,
        { state, items, asks: (await askedOf(first))?.body },
      );
      const commands = host.ran.flatMap(({ command }) =>
        "profile" in command ? [{ type: command.type, agent: command.profile.agent }] : [],
      );
      proof.expect(
        "only the installed agent performed work",
        commands.some(({ type }) => type === "run") &&
          commands.every(
            ({ type, agent }) =>
              agent === "sample-agent" || (type === "probe" && agent === "claude"),
          ),
        commands,
      );
      proof.expect(
        "GitHub merged one pull request with the agent's file",
        proof.github.opened.length === 1 &&
          proof.github.merged.size === 1 &&
          (await proof.originMainFiles()).includes("widgets.txt"),
        { opened: proof.github.opened, merged: [...proof.github.merged] },
      );
      proof.expect("GitHub got no call it doesn't know", github.unknown.length === 0, [
        ...new Set(github.unknown),
      ]);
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
