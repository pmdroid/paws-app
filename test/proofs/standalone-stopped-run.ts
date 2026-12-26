import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { FakeStep } from "../../src/acp/testing/script";
import { getItemCandidateSteps, getWorkItemSteps, latestItemIssueVmSteps } from "../../src/db";
import { migratedHome } from "../helpers";
import { folderState, gitIn, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import { addVmHost, machineEnv, openPaws, reachable, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const POLICY = `specVersion: "0.1"
items:
  - id: both-halves
    kind: command
    gate: beforePR
    exec: ["test", "-f", "half.txt", "-a", "-f", "rest.txt"]
    timeoutSeconds: 60
`;
const HALF = "echo half > half.txt && git add half.txt && git commit -q -m 'First half'";
const REST = `
{ echo "commits: $(git log --format=%s | tr '\\n' ' ')"
  echo "draft: $(cat draft.txt)"; } > rest.txt
git add -A && git commit -q -m 'Second half'`;
const sh = (script: string): FakeStep => ({
  ...{ type: "terminal", command: "sh", args: ["-c", script] },
});

export default {
  covers: [
    "src/local-repositories/**",
    "src/runner-bundles/publish.ts",
    "src/runner-backend/checkpoint.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "A run on a local folder whose agent dies halfway goes on in a new VM, with the commits and the files the first VM had",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const folder = await ownersFolder(join(process.env.PAWS_VERIFY_ROOT!, "owner", "widgets"), {
        ".agents/paws.yaml": "version: 1\n",
        ".agents/closeout.yaml": POLICY,
      });
      const before = folderState(folder.path);
      const home = await migratedHome(join(root, "paws"));
      const paws = await openPaws({
        ...machineEnv(root, home, network.path),
        // Why: The owner signs in one agent, which then also reviews.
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
            ? [sh(HALF), sh("echo draft > draft.txt"), { type: "crash" }]
            : [sh(REST)];
        },
      });
      closers.unshift(host.stop);
      const added = await paws.send("/api/local-repositories", { path: folder.path });
      const { itemId } = await paws.send("/api/work", {
        clientToken: "halfway",
        title: "Make both halves",
        brief: "Make them.",
        acceptanceCriteria: "",
        repository: added.id,
        mode: "code",
      });
      const read = () =>
        store.run(function* (q) {
          return {
            item: (yield* getWorkItemSteps(q, itemId))!,
            candidate: yield* getItemCandidateSteps(q, itemId),
            vm: yield* latestItemIssueVmSteps(q, itemId),
          };
        });
      type State = Awaited<ReturnType<typeof read>>;
      const until = (what: string, done: (now: State) => boolean) =>
        waitCalmly(
          proof,
          what,
          async () => {
            const now = await read();
            if (now.item.state === "queued") await paws.look();
            return done(now);
          },
          120_000,
        );
      await until("the first agent dies halfway", ({ item }) => item.state === "failed");
      const stopped = await read();
      // Why: What Paws writes when the VM's provider no longer has it.
      await store.run((q) =>
        q.exec(
          q.orm
            .update(q.t.issueVm)
            .set({ state: "failed", failure: "The provider no longer lists the VM" })
            .where(eq(q.t.issueVm.id, stopped.vm!.id)),
        ),
      );
      // Why: Paws refuses the button while it still puts the stopped run away.
      await waitCalmly(proof, "the owner's restart is taken", async () => {
        const { version } = (await read()).item;
        const answer = await paws.request("/api/execution-controls", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ itemId, workItemId: itemId, action: "restart_failed", version }),
        });
        return answer.ok;
      });
      await until("the final checks end", ({ item }) =>
        ["completed", "failed", "manual", "awaiting_input", "cancelled"].includes(item.state),
      );

      const { item, candidate, vm } = await read();
      const runs = host.ran.filter((one) => one.command.type === "run").map((one) => one.vm);
      proof.expect(
        "the second half ran in the new VM, and the final checks passed",
        item.state === "completed" &&
          item.acceptedHead === candidate?.sha &&
          Bun.deepEquals(runs, [stopped.vm!.id, vm!.id]),
        { state: item.state, runs },
      );
      const copy = join(home, "local-repositories", `${added.id.slice("local:".length)}.git`);
      const rest = await gitIn(copy, "show", `${candidate!.sha}:rest.txt`);
      proof.expect(
        "the new VM had the first half's commit and the file that was not committed",
        /^commits: .*First half First $/m.test(rest) && /^draft: draft$/m.test(rest),
        { rest },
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
