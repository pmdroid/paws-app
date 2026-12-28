import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps } from "../../src/db";
import { agentsYaml, CLAUDE_ONLY } from "../fixture-agents";
import { ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  homeWithClaude,
  filesHolding,
  machineEnv,
  openPaws,
  reachable,
  say,
  spaced,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const SIGN_IN = "sk-ant-oat01-standalone-install-sign-in";
const SAID = "The shelf counts are in the file.";
const SETTLED = ["completed", "failed", "manual", "cancelled", "awaiting_input"];
const COUNT = "echo 12 > shelves.txt && git add shelves.txt && git commit -qm Count";

export default {
  covers: [
    "src/issue-vm/**",
    "src/runner-placement/**",
    "src/runner-daemon/**",
    "src/runner-coordinator/enrollment-listener.ts",
    "src/provisioning/release.ts",
    "src/work-start/**",
    "test/proofs/fixtures/refused-network.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "On an empty database, with every address outside this computer refused, a local Paws opens with no account. Its owner signs in one agent, adds a VM host and starts a code change in a folder. It is done in a VM, and its transcript opens from this computer, also after a restart. Nothing calls GitHub or Linear, and no stored file holds the agent's sign-in.",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const home = await homeWithClaude(root);
      const env = machineEnv(root, home, network.path);

      const first = await openPaws(env);
      closers.push(first.paws.stop);
      const { send, session } = first;
      proof.expect(
        "the dashboard opens for its owner with no account to sign in to",
        session.mode === "local" && session.signIn === null && session.role === "admin",
        { mode: session.mode, signIn: session.signIn, role: session.role },
      );

      const host = await addVmHost(first, {
        root,
        signIn: SIGN_IN,
        limit: 1,
        steps: (command) =>
          command.type === "run"
            ? [{ type: "terminal", command: "sh", args: ["-c", COUNT] }, say(SAID)]
            : [],
      });
      closers.unshift(host.stop);

      const { path } = await ownersFolder(join(root, "shelves"), {
        ".agents/paws.yaml": agentsYaml(CLAUDE_ONLY),
        ".agents/closeout.yaml":
          'specVersion: "0.1"\nitems:\n  - id: counted\n    kind: command\n    gate: beforePR\n    exec: ["test", "-f", "shelves.txt"]\n    timeoutSeconds: 60\n',
      });
      const work = {
        clientToken: "count",
        title: "Count the shelves",
        brief: "Write down how many shelves there are.",
        acceptanceCriteria: "",
      };
      const refused = await first.request("/api/work", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...work, repository: null }),
      });
      proof.expect("work without a folder is refused", refused.status === 400, {
        status: refused.status,
        answer: await refused.text(),
      });
      const { id } = await send("/api/local-repositories", { path });
      const { itemId } = await send("/api/work", { ...work, repository: id });
      const state = async () =>
        (await first.paws.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? "";
      const look = spaced(first.look);
      await waitCalmly(
        proof,
        "the change settles",
        async () => {
          await look();
          return SETTLED.includes(await state());
        },
        120_000,
      );
      const runs = host.ran.flatMap(({ command }) =>
        command.type === "run" ? [command.runId] : [],
      );
      proof.expect(
        "the change is done after one agent turn",
        (await state()) === "completed" && runs.length === 1,
        { state: await state(), runs, failures: host.failures },
      );
      const stored = readdirSync(join(home, "runner-transcripts"));
      const transcript = async (paws: typeof first) =>
        (await paws.request(`/api/runs/transcript?run=${runs[0]}`)).text();
      proof.expect(
        "the transcript is stored on this computer and opens from there",
        stored.length > 0 && (await transcript(first)).includes(SAID),
        stored,
      );

      for (const close of closers.splice(0)) await close();
      const second = await openPaws(env);
      closers.push(second.paws.stop);
      proof.expect(
        "the same transcript opens after a restart",
        (await transcript(second)).includes(SAID),
        stored,
      );
      const leaked = filesHolding(root, SIGN_IN);
      proof.expect("no stored file holds the agent's sign-in", leaked.length === 0, leaked);
      network.expectNoCodeHostOrTracker(proof);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
