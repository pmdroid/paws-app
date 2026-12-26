import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { FakeStep } from "../../src/acp/testing/script";
import { getWorkItemSteps, type WorkItemRecord } from "../../src/db";
import { ISSUE_VM_SWEEP_JOB } from "../../src/issue-vm";
import type { createLocalRepositories } from "../../src/local-repositories";
import { migratedHome } from "../helpers";
import { folderState, gitIn, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import { addVmHost, machineEnv, openPaws, reachable, waitCalmly } from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const POLICY = `specVersion: "0.1"
items:
  - id: labeled
    kind: command
    gate: beforePR
    exec: ["test", "-f", "labels.txt"]
    timeoutSeconds: 60
`;
type Change = Extract<
  Awaited<ReturnType<ReturnType<typeof createLocalRepositories>["change"]>>,
  { headSha: string }
>;
const ENDED = ["completed", "failed", "manual", "awaiting_input", "cancelled"];
const sh = (script: string): FakeStep => ({
  ...{ type: "terminal", command: "sh", args: ["-c", script] },
});
const LABEL = "echo labels > labels.txt && git add -A && git commit -q -m 'Label the shelves'";
// Why: A run has no remote. Paws gives it the newest commit of the branch as origin/main.
const BRING_IN = "git merge -q --no-edit origin/main";

export default {
  covers: [
    "src/local-repositories/**",
    "src/db/local-acceptance.ts",
    "src/session-controls/message-route.ts",
    "src/dashboard/src/client/local-change.ts",
    "test/proofs/fixtures/standalone-paws.ts",
    "test/proofs/fixtures/standalone-vms.ts",
  ],
  summary:
    "The owner registers a folder, reviews the change that an agent made to it, is refused while the branch has newer commits, asks for more work, and accepts the result as one new branch. Nothing else in the folder changes, and the work that waited for the change starts",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const { path } = await ownersFolder(join(process.env.PAWS_VERIFY_ROOT!, "owner", "shelf"), {
        ".agents/paws.yaml": "version: 1\n",
        ".agents/closeout.yaml": POLICY,
      });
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
        ...{ root, signIn: "sk-ant-oat01-local", limit: 1 },
        steps(command) {
          if (command.type !== "run") return [];
          turns += 1;
          return [sh(turns === 2 ? BRING_IN : LABEL)];
        },
      });
      closers.unshift(host.stop);
      const added = await paws.send("/api/local-repositories", { path });
      const start = async (title: string): Promise<string> => {
        const work = { clientToken: title, title, brief: "Do it.", acceptanceCriteria: "" };
        return (await paws.send("/api/work", { ...work, repository: added.id, mode: "code" }))
          .itemId;
      };
      const read = async (itemId: string): Promise<WorkItemRecord> =>
        (await store.run((q) => getWorkItemSteps(q, itemId)))!;
      const review = async (itemId: string) =>
        (await (await paws.request(`/api/work/local-change?item=${itemId}`)).json()) as Change;
      // Why: With one VM, the next work also waits for the sweep that removes the last one.
      const look = async () => {
        await paws.look();
        await paws.look(ISSUE_VM_SWEEP_JOB);
      };
      const finished = (itemId: string) =>
        waitCalmly(
          proof,
          "the final checks end",
          async () => {
            const { state } = await read(itemId);
            if (state === "queued") await look();
            return ENDED.includes(state);
          },
          120_000,
        );
      const accept = (change: { itemId: string; baseSha: string; headSha: string }) =>
        paws.send("/api/work/local-change", {
          ...{ itemId: change.itemId, baseSha: change.baseSha, headSha: change.headSha },
          newBranch: "labels",
        });

      const first = await start("Label the shelves");
      const waiting = await start("Print the labels");
      const { key, version } = await read(waiting);
      await paws.send(
        "/api/work/relations",
        { key, version, dependsOn: [(await read(first)).key], parentKey: null },
        "PUT",
      );
      await finished(first);
      const change = await review(first);
      proof.expect(
        "the owner sees the commits, files and lines of the change",
        change.commitCount === 1 &&
          change.commits[0]?.subject === "Label the shelves" &&
          Bun.deepEquals(change.files, [{ path: "labels.txt", added: 1, removed: 0 }]) &&
          change.diff?.includes("+labels") === true &&
          !JSON.stringify(change).includes(path),
        change,
      );

      // Why: Only the committed files change here. The work that isn't committed stays as it was.
      const tree = await gitIn(path, "rev-parse", "HEAD^{tree}");
      const newer = await gitIn(path, "commit-tree", tree, "-p", "HEAD", "-m", "The owner's own");
      await gitIn(path, "update-ref", "refs/heads/master", newer);
      const status = await gitIn(path, "status", "--porcelain=v2", "--branch");
      const before = folderState(path);
      const refused = await accept(change);
      proof.expect(
        "a change that is older than the branch is refused, and the folder stays the same",
        Bun.deepEquals(refused, { outcome: "refused", reason: "source_moved" }) &&
          Bun.deepEquals(folderState(path), before),
        refused,
      );

      await paws.send("/api/session/messages", {
        ...{ itemId: first, message: "The branch has new commits. Bring them in." },
        ...{ requestId: "more", startFresh: true, continueChange: true },
      });
      await waitCalmly(
        proof,
        "more work is there",
        async () => (await review(first)).moreWork !== null,
      );
      const { moreWork } = await review(first);
      const next = await store.run((q) =>
        q.one(
          q.orm
            .select({ id: q.t.itemContinuation.itemId, branch: q.t.itemContinuation.branch })
            .from(q.t.itemContinuation),
        ),
      );
      await finished(next!.id);
      const second = await review(next!.id);
      proof.expect(
        "more work goes on from the change, on top of the newest commit of the branch",
        second.baseSha === newer &&
          second.commits.some((one) => one.sha === change.headSha) &&
          Bun.deepEquals(second.files, change.files),
        { newer, moreWork, state: (await read(next!.id)).state, second },
      );
      const still = await read(waiting);
      proof.expect(
        "other work still waits, and nobody wrote to the folder",
        still.state === "queued" && Bun.deepEquals(folderState(path), before),
        { state: still.state },
      );

      const accepted = await accept(second);
      const again = await accept(second);
      proof.expect(
        "accepting adds the branch once, at the commit that the owner saw",
        Bun.deepEquals(accepted, { outcome: "accepted", branch: "labels", head: second.headSha }) &&
          Bun.deepEquals(again, accepted) &&
          (await gitIn(path, "for-each-ref", "--format=%(refname:short) %(objectname)")) ===
            `labels ${second.headSha}\nmaster ${newer}`,
        { accepted, again },
      );
      const inGit = (line: string) => line.startsWith("./.git");
      proof.expect(
        "the open branch, the files and the work that isn't committed are the same",
        (await gitIn(path, "status", "--porcelain=v2", "--branch")) === status &&
          Bun.deepEquals(
            folderState(path).filter((line) => !inGit(line)),
            before.filter((line) => !inGit(line)),
          ),
        { status },
      );
      await waitCalmly(proof, "the work that waited starts", async () => {
        await look();
        return (await read(waiting)).state !== "queued";
      });
      const delivered = [await read(first), await read(next!.id)].map((item) => item.deliveredHead);
      proof.expect(
        "both parts of the change count as finished",
        delivered.every((head) => head === second.headSha),
        { delivered },
      );
      network.expectNoCodeHostOrTracker(proof);
      proof.expect("no part of the computer failed", host.failures.length === 0, host.failures);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
