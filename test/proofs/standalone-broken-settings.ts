import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getPolicyOutage, getWorkItemSteps } from "../../src/db";
import { POLICY_BLOCK_CHECK_JOB } from "../../src/loop";
import { getQuestion } from "../../src/questions";
import { migratedHome } from "../helpers";
import { gitIn, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import { addVmHost, machineEnv, openPaws, reachable, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const SETTINGS = ".agents/paws.yaml";
const POLICY = `specVersion: "0.1"
items:
  - id: something
    kind: command
    gate: beforePR
    exec: ["true"]
    timeoutSeconds: 60
`;

export default {
  covers: [
    "src/local-repositories/**",
    "src/loop/policy-outage.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "Work on a local folder waits without an agent turn while the owner's settings are broken",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const folder = await ownersFolder(join(process.env.PAWS_VERIFY_ROOT!, "owner", "widgets"), {
        [SETTINGS]: "version: 1\n",
        ".agents/closeout.yaml": POLICY,
      });
      const paws = await openPaws({
        ...machineEnv(root, await migratedHome(join(root, "paws")), network.path),
        // Why: The owner signs in one agent, which then also reviews.
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "claude-sonnet-5-6",
      });
      closers.push(paws.paws.stop);
      const { store } = paws.paws;
      const host = await addVmHost(paws, {
        ...{ root, signIn: "sk-ant-oat01-local", limit: 1 },
        steps: () => [],
      });
      closers.unshift(host.stop);
      const added = await paws.send("/api/local-repositories", { path: folder.path });
      const commit = async (text: string) => {
        writeFileSync(join(folder.path, SETTINGS), text);
        await gitIn(folder.path, "commit", "--quiet", "--all", "--message=Settings");
      };
      await commit("version: [");
      const { itemId } = await paws.send("/api/work", {
        ...{ clientToken: "waits", title: "Change a file", brief: "Change it." },
        ...{ acceptanceCriteria: "", repository: added.id, mode: "code" },
      });

      const outage = () => getPolicyOutage(store, added.id);
      const until = (what: string, done: () => Promise<boolean>, queue?: string) =>
        waitCalmly(
          proof,
          what,
          async () => {
            await paws.look(queue);
            return done();
          },
          120_000,
        );
      const turns = () => host.ran.filter((one) => one.command.type === "run").length;
      const asked = await until(
        "the owner is asked, or an agent starts",
        async () => turns() > 0 || Boolean((await outage())?.questionId),
      );
      const found = await outage();
      const question = found?.questionId ? await getQuestion(store, found.questionId) : null;
      const item = await store.run((q) => getWorkItemSteps(q, itemId));
      proof.expect(
        "the work waits, and the owner reads which file is broken",
        asked &&
          turns() === 0 &&
          item?.state === "queued" &&
          question?.body.includes(SETTINGS) === true,
        { state: item?.state, turns: turns(), found },
      );

      await commit("version: 1\n");
      const repaired = await until(
        "the wait ends with the repair",
        async () => (await outage()) === null,
        POLICY_BLOCK_CHECK_JOB,
      );
      proof.expect(
        "the repair settles the question",
        repaired &&
          question !== null &&
          (await getQuestion(store, question.id))?.status === "cancelled",
      );
      proof.expect(
        "the agent starts after the repair",
        await until("the agent's turn", async () => turns() > 0),
      );
      network.expectNoCodeHostOrTracker(proof);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
