import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { getWorkItemSteps } from "../../src/db";
import { findOpenQuestion } from "../../src/questions";
import { migratedHome } from "../helpers";
import { folderState, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  machineEnv,
  openPaws,
  reachable,
  say,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/loop/nothing-to-publish.ts",
    "src/loop/orchestrator.ts",
    "src/loop/question-effects.ts",
  ],
  summary:
    "The owner can retry a local code task that made no changes and explicitly complete an empty result",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const folder = await ownersFolder(join(process.env.PAWS_VERIFY_ROOT!, "owner", "widgets"), {
        ".agents/paws.yaml": "version: 1\n",
        ".agents/closeout.yaml":
          'specVersion: "0.1"\nitems:\n  - id: readme\n    kind: command\n    gate: beforePR\n    exec: ["test", "-f", "README.md"]\n    timeoutSeconds: 60\n',
      });
      const before = folderState(folder.path);
      const home = await migratedHome(join(root, "paws"));
      const paws = await openPaws({
        ...machineEnv(root, home, network.path),
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "claude-sonnet-5-6",
      });
      closers.push(paws.paws.stop);
      const { store } = paws.paws;
      let turns = 0;
      const host = await addVmHost(paws, {
        root,
        signIn: "sk-ant-oat01-local",
        limit: 1,
        steps(command) {
          if (command.type !== "run") return [];
          turns += 1;
          return turns === 1
            ? [
                { type: "terminal", command: "cat", args: ["missing.txt"] },
                say("I could not read the file."),
              ]
            : [say("No changes are necessary.")];
        },
      });
      closers.unshift(host.stop);
      const added = await paws.send("/api/local-repositories", { path: folder.path });
      const { itemId } = await paws.send("/api/work", {
        clientToken: "empty",
        title: "Update the widgets",
        brief: "Update the file.",
        acceptanceCriteria: "",
        repository: added.id,
        mode: "code",
      });
      const wait = (state: string) =>
        waitCalmly(
          proof,
          "the item reaches " + state,
          async () => {
            const item = (await store.run((q) => getWorkItemSteps(q, itemId)))!;
            if (item.state === "queued") await paws.look();
            if (item.state === "awaiting_input")
              return !!(await findOpenQuestion(store, item.sessionId));
            return ["completed", "failed", "cancelled"].includes(item.state);
          },
          120_000,
        );
      for (const [index, answer] of [
        "Send back to the agent",
        "Complete without a change",
      ].entries()) {
        await wait("awaiting_input");
        const item = (await store.run((q) => getWorkItemSteps(q, itemId)))!;
        const question = await findOpenQuestion(store, item.sessionId);
        proof.expect(
          "the empty turn awaits the owner before completion",
          item.state === "awaiting_input" &&
            item.acceptedHead === null &&
            turns === index + 1 &&
            question?.reason === "nothing_to_publish" &&
            question.body.includes("local folder") &&
            question.options.includes(answer),
          { state: item.state, turns, reason: question?.reason },
        );
        if (!question) return;
        await paws.send("/api/questions/answer", { questionId: question.id, answer });
      }
      await wait("completed");
      const item = (await store.run((q) => getWorkItemSteps(q, itemId)))!;
      const change = await paws.request(`/api/work/local-change?item=${itemId}`);
      proof.expect(
        "the owner completed without review or a branch to accept",
        item.state === "completed" &&
          turns === 2 &&
          item.acceptedHead === null &&
          !host.ran.some(({ command }) => command.type === "review") &&
          change.ok &&
          (await change.json()) === null,
        { state: item.state, turns },
      );
      proof.expect(
        "the folder is the same byte for byte",
        Bun.deepEquals(folderState(folder.path), before),
        { entries: before.length },
      );
      network.expectNoCodeHostOrTracker(proof);
      proof.expect("no part of the computer failed", host.failures.length === 0, host.failures);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
