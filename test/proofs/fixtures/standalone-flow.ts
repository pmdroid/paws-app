import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps, listOpenQuestions, type WorkItemRecord } from "../../../src/db";
import { setupLink } from "../../../src/onboarding";
import { runPluginCli } from "../../../src/plugin-packages";
import { migratedHome, withHomeStore } from "../../helpers";
import type { ProofContext } from "../harness";
import { gitForGitHub, gitHubOverFetch } from "./github-over-fetch";
import { addMachine, onlyGitHub, PACKAGES, PRICES } from "./standalone-agent";
import { connectGitHub, openWithGitHub, PUBLIC, type OpenedWithGitHub } from "./standalone-github";
import { machineEnv, spaced, waitCalmly } from "./standalone-paws";

const OURS = ["plugin-github", "plugin-anthropic", "plugin-claude"];
const ENDS = ["merged", "failed", "manual", "cancelled", "completed"];

type Run = { id: string; state: string; title: string; waitsForMe: boolean };
type Page = {
  revision: number;
  steps: { name: string; state: string }[];
  asks: { buttons: unknown[]; form?: { value?: unknown } }[];
};

export const runsOf = async ({ send }: OpenedWithGitHub): Promise<Run[]> =>
  (await send("/api/workflows/runs")).runs;
export const pageOf = ({ send }: OpenedWithGitHub, run: string): Promise<Page> =>
  send(`/api/workflows/runs/${run}`);
export const stepsOf = async (paws: OpenedWithGitHub, run: string) =>
  (await pageOf(paws, run)).steps.map(({ name, state }) => `${name} ${state}`);
export const itemOf = async (paws: OpenedWithGitHub, id: string) =>
  (await paws.store.run((q) => getWorkItemSteps(q, id)))!;

/* Why: Gives the yes the way the page of the run does. */
export async function pressGo(paws: OpenedWithGitHub, run: string) {
  const page = await pageOf(paws, run);
  return await paws.send(`/api/workflows/runs/${run}`, {
    ...{ do: "press", seen: page.revision, step: "go", choice: "go" },
    value: page.asks[0]!.form?.value,
  });
}

/* Why: A Paws with GitHub, our agent and a configuration repository. It can stop and open again, and only then gets its computer. */
export async function withFlowPaws(
  proof: ProofContext,
  act: (world: {
    first: OpenedWithGitHub;
    admin: { workspaceId: string; userId: string };
    files: { runs: boolean }[];
    restart(): Promise<OpenedWithGitHub>;
    addComputer(paws: OpenedWithGitHub, command?: () => string): Promise<void>;
    waitForEnd(paws: OpenedWithGitHub, itemIds: string[]): Promise<WorkItemRecord[]>;
  }) => Promise<void>,
) {
  const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
  mkdirSync(root, { mode: 0o700 });
  const github = gitHubOverFetch(proof, root);
  const realGit = gitForGitHub(root, proof.origin);
  const refused: string[] = [];
  const online = onlyGitHub(github, refused);
  const closers: (() => Promise<unknown>)[] = [];
  const failures: string[][] = [];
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
        ["install", ...OURS.map((name) => join(import.meta.dir, "../../../packages", name))],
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
    proof.expect("the configuration repository has no problem", !source.problem, source);
    for (const { package: name, version } of PACKAGES)
      await first.send("/api/settings/plugin-packages", { package: name, version });
    await act({
      ...{ first, admin, files },
      async restart() {
        await first.stop();
        closers.shift();
        const second = await openWithGitHub(env);
        closers.push(second.stop);
        await second.signIn("/auth/github");
        return second;
      },
      async addComputer(paws, command) {
        const host = await addMachine(paws, root, admin.userId, closers, command);
        failures.push(host.failures);
      },
      async waitForEnd(paws, itemIds) {
        const look = spaced(paws.look);
        const items = () => Promise.all(itemIds.map((id) => itemOf(paws, id)));
        await waitCalmly(
          proof,
          "the work ends",
          async () => {
            await look();
            return (await items()).every(({ state }) => ENDS.includes(state));
          },
          150_000 * itemIds.length,
        );
        await waitCalmly(proof, "every flow ends", async () =>
          (await runsOf(paws)).every(({ state }) => !["running", "waiting"].includes(state)),
        );
        const ended = await items();
        proof.expect(
          "all of the work is merged",
          ended.every(({ state }) => state === "merged"),
          {
            states: ended.map(({ state }) => state),
            asks: (await listOpenQuestions(paws.store)).map(({ body }) => body),
          },
        );
        return ended;
      },
    });
    proof.expect("GitHub got no call it doesn't know", github.unknown.length === 0, [
      ...new Set(github.unknown),
    ]);
    proof.expect("no part of the computer failed", failures.flat().length === 0, failures);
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
}
