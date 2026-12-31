import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps, listOpenQuestions, listWorkItems } from "../../src/db";
import { setupLink } from "../../src/onboarding";
import { runPluginCli } from "../../src/plugin-packages";
import { agentsYaml } from "../fixture-agents";
import { flowFile, issue } from "../issue-flow-world";
import { migratedHome, withHomeStore } from "../helpers";
import { gitForGitHub, gitHubOverFetch } from "./fixtures/github-over-fetch";
import { addMachine, AGENTS, onlyGitHub, PACKAGES, PRICES } from "./fixtures/standalone-agent";
import {
  connectGitHub,
  openWithGitHub,
  PUBLIC,
  type OpenedWithGitHub,
} from "./fixtures/standalone-github";
import { machineEnv, spaced, waitCalmly } from "./fixtures/standalone-paws";
import { startWorkFromIssue } from "../../src/work-start";
import type { Proof } from "./harness";

const FOLDER = ".paws/workflows";
const OURS = ["plugin-github", "plugin-anthropic", "plugin-claude"];
const LABEL = "ask first";

type Run = { id: string; state: string; title: string; waitsForMe: boolean };
const runsOf = async ({ send }: OpenedWithGitHub): Promise<Run[]> =>
  (await send("/api/workflows/runs")).runs;

export default {
  covers: ["src/issue-flows/**", "src/workflows/**", "src/executions/**", "src/configuration/**"],
  summary:
    "A label sends an issue to a flow where a person decides before the agent starts. The work waits, also after a restart of Paws. Once an admin starts it on the Workflows page, the agent works, Closeout passes and the pull request is merged",
  files: {
    ".agents/paws.yaml": agentsYaml(AGENTS),
    [`${FOLDER}/default.yaml`]: flowFile("default"),
    [`${FOLDER}/ask-first.yaml`]: flowFile("ask-first"),
  },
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
      const quiet = () => {};
      await withHomeStore(home, (store) =>
        runPluginCli(
          ["install", ...OURS.map((name) => join(import.meta.dir, "../../packages", name))],
          quiet,
          quiet,
          async () => ({ store, close: async () => {}, secretsDir: join(home, "secrets") }),
        ),
      );
      const first = await openWithGitHub(env);
      closers.push(first.stop);
      const link = new URL(setupLink(join(home, "secrets"), PUBLIC));
      const admin = await first.signIn(link.pathname + link.search, github.fields);
      await connectGitHub(first, admin.workspaceId);
      await first.send("/api/workflows/source", { repository: "acme/widgets" }, "PUT");
      const readFiles = () => first.send("/api/workflows");
      await waitCalmly(proof, "Paws reads the flow", async () => (await readFiles()).files.length);
      const { files, source } = await readFiles();
      proof.expect(
        "the files of the documentation are right and take issues",
        files.length === 2 && files.every(({ runs }: { runs: boolean }) => runs) && !source.problem,
        { files, source },
      );

      for (const { package: name, version } of PACKAGES)
        await first.send("/api/settings/plugin-packages", { package: name, version });
      const handed = await startWorkFromIssue(first.store, {
        ...issue("ACME-1", { owner: admin }),
        brief: {
          ...{ key: "ACME-1", title: "Count widgets per shelf", labels: [LABEL] },
          description: "Write the shelf count to widgets.txt.",
        },
      });
      proof.expect("the issue takes the flow of its label", handed.kind === "waits", handed);
      const [{ id: itemId }] = (await listWorkItems(first.store)) as [{ id: string }];
      const itemOf = async (paws: OpenedWithGitHub) =>
        (await paws.store.run((q) => getWorkItemSteps(q, itemId)))!;
      const lookFirst = spaced(first.look);
      await waitCalmly(proof, "somebody has to decide", async () => {
        await lookFirst();
        return (await runsOf(first)).some(({ waitsForMe }) => waitsForMe);
      });
      const asked = { run: (await runsOf(first))[0]!, item: await itemOf(first) };
      proof.expect(
        "the work waits for a person and has no run of an agent",
        asked.item.currentRunId === null && asked.run.state === "waiting",
        { state: asked.item.state, run: asked.run },
      );
      await first.stop();
      closers.shift();

      const second = await openWithGitHub(env);
      closers.push(second.stop);
      await second.signIn("/auth/github");
      const path = `/api/workflows/runs/${asked.run.id}`;
      const page = await second.send(path);
      const host = await addMachine(second, root, admin.userId, closers);
      proof.expect(
        "after a restart it still asks the same",
        page.asks.length === 1 &&
          page.asks[0].buttons.length === 2 &&
          (await itemOf(second)).currentRunId === null,
        page.asks,
      );
      const pressed = await second.send(path, {
        ...{ do: "press", seen: page.revision, step: "go", choice: "go" },
        value: page.asks[0].form?.value ?? undefined,
      });
      proof.expect("the decision is saved", pressed.kind === "saved", pressed.reason);
      const look = spaced(second.look);
      await waitCalmly(
        proof,
        "the work is merged",
        async () => {
          await look();
          return ["merged", "failed", "manual", "cancelled"].includes((await itemOf(second)).state);
        },
        150_000,
      );
      await waitCalmly(
        proof,
        "the flow ends",
        async () => (await runsOf(second))[0]!.state !== "running",
      );
      const [run, ...others] = await runsOf(second);
      const steps = (await second.send(path)).steps.map(
        ({ name, state }: { name: string; state: string }) => `${name} ${state}`,
      );
      const { state } = await itemOf(second);
      const asks = (await listOpenQuestions(second.store)).map(({ body }) => body);
      proof.expect(
        "the agent's work is merged and the flow is done",
        state === "merged" && run!.state === "done" && others.length === 0,
        { state, asks, run, steps },
      );
      proof.expect(
        "GitHub merged one pull request with the agent's file",
        proof.github.merged.size === 1 && (await proof.originMainFiles()).includes("widgets.txt"),
        [...proof.github.merged],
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
