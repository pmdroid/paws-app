import { eq } from "drizzle-orm";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseIssueDetailResponse } from "../../src/dashboard/src/contract";
import { getWorkItemSteps } from "../../src/db";
import { itemReadiness } from "../../src/intake";
import { ISSUE_VM_SWEEP_JOB } from "../../src/issue-vm";
import { findOpenQuestion } from "../../src/questions";
import { gitIn, ownersFolder } from "../local-folder";
import { refuseNetwork } from "./fixtures/refused-network";
import {
  addVmHost,
  homeWithClaude,
  machineEnv,
  openPaws,
  reachable,
  say,
  spaced,
  waitCalmly,
} from "./fixtures/standalone-paws";
import type { Proof } from "./harness";

const LABEL = "echo labels > labels.txt && git add labels.txt && git commit -qm Labels";

export default {
  covers: [
    "src/core/states.ts",
    "src/intake/item-order.ts",
    "src/intake/set-dependencies.ts",
    "src/loop/nothing-to-publish.ts",
    "src/db/local-acceptance.ts",
  ],
  summary:
    "Completing without a change, accepting a branch and finishing an answer each release dependent work once, even across a restart.",
  agent: () => [],
  async run(proof) {
    const root = join(process.env.PAWS_VERIFY_ROOT!, "standalone");
    mkdirSync(root, { mode: 0o700 });
    const network = refuseNetwork(root, reachable);
    const closers: (() => Promise<unknown>)[] = [];
    try {
      const { path } = await ownersFolder(join(root, "widgets"), {
        ".agents/paws.yaml": "version: 1\n",
        ".agents/closeout.yaml":
          'specVersion: "0.1"\nitems:\n  - id: readme\n    kind: command\n    gate: beforePR\n    exec: ["test", "-f", "README.md"]\n    timeoutSeconds: 60\n',
      });
      const env = {
        ...machineEnv(root, await homeWithClaude(root), network.path),
        PAWS_DEFAULT_REVIEWER_AGENT: "claude",
        PAWS_DEFAULT_REVIEWER_MODEL: "claude-sonnet-5-6",
      };
      let paws = await openPaws(env);
      closers.push(() => paws.paws.stop());
      let edit: string;
      const host = await addVmHost(paws, {
        root,
        signIn: "sk-ant-oat01-local",
        limit: 1,
        steps(command) {
          if (command.type === "task") return [say("There are two widgets.")];
          if (command.type !== "run") return [];
          if (command.itemId !== edit) return [say("No changes are necessary.")];
          return [{ type: "terminal", command: "sh", args: ["-c", LABEL] }];
        },
      });
      closers.unshift(host.stop);
      const { id } = await paws.send("/api/local-repositories", { path });
      const read = async (itemId: string) =>
        (await paws.paws.store.run((q) => getWorkItemSteps(q, itemId)))!;
      const dispatches = (itemId: string) =>
        host.ran.filter(({ command: c }) => c.type === "task" && c.itemId === itemId).length;
      const start = async (title: string, mode = "answer"): Promise<string> => {
        const work = { clientToken: title, title, brief: title, acceptanceCriteria: "", mode };
        const repository = mode === "code" ? id : null;
        return (await paws.send("/api/work", { ...work, repository })).itemId;
      };
      const follow = async (blocker: string) => {
        const first = await read(blocker);
        const next = await start("Follow " + first.key);
        const { key, version } = await read(next);
        const result = await paws.send(
          "/api/work/relations",
          { key, version, dependsOn: [first.key], parentKey: null },
          "PUT",
        );
        proof.expect(
          key + " waits for " + first.key,
          result.readiness === "blocked" && dispatches(next) === 0,
          result,
        );
        return next;
      };
      const look = spaced(async () => {
        await paws.look();
        await paws.look(ISSUE_VM_SWEEP_JOB);
      });
      const wait = async (what: string, done: () => Promise<boolean>) => {
        if (!(await waitCalmly(proof, what, () => look().then(done)))) throw new Error(what);
      };
      const complete = (itemId: string) =>
        wait(itemId + " completes", async () => (await read(itemId)).state === "completed");
      const get = async (url: string) => {
        const response = await paws.request(url);
        if (!response.ok) throw new Error(await response.text());
        return response.json();
      };
      const empty = await start("Check the labels", "code");
      const waiting = await follow(empty);
      const { sessionId, key: blocker } = await read(empty);
      const { key } = await read(waiting);
      const detail = async () => {
        const page = parseIssueDetailResponse(await get(`/api/issues/${key}`));
        if (!page.ok) throw new Error(page.error);
        return page.response.issue;
      };
      const question = () => findOpenQuestion(paws.paws.store, sessionId);
      await wait("the owner can complete without changes", async () => !!(await question()));
      const before = await detail();
      proof.expect(
        "the empty turn holds its dependent until the owner decides",
        (await read(waiting)).state === "queued" &&
          dispatches(waiting) === 0 &&
          before.relations?.canEdit === true &&
          before.relations.readiness === "blocked" &&
          Bun.deepEquals(before.relations.blocking, [blocker]),
        before.relations,
      );
      const answer = "Complete without a change";
      await paws.send("/api/questions/answer", { questionId: (await question())!.id, answer });
      await complete(empty);
      await complete(waiting);
      const { state: terminal, deliveredHead } = await read(empty);
      const decisions = await paws.paws.store.run((q) => {
        const t = q.t.question;
        return q.all(
          q.orm.select({ reason: t.reason, answer: t.answer }).from(t).where(eq(t.itemId, empty)),
        );
      });
      const branch = await get(`/api/work/local-change?item=${empty}`);
      const branches = await gitIn(path, "branch", "--format=%(refname:short)");
      proof.expect(
        "the owner completed once without a delivery or a branch",
        terminal === "completed" &&
          deliveredHead === null &&
          branch === null &&
          branches === "master" &&
          Bun.deepEquals(decisions, [{ reason: "nothing_to_publish", answer }]),
        { terminal, deliveredHead, branch, branches, decisions },
      );

      edit = await start("Label the widgets", "code");
      const afterEdit = await follow(edit);
      await complete(edit);
      const branchView = z.object({ baseSha: z.string(), headSha: z.string() });
      const review = branchView.parse(await get(`/api/work/local-change?item=${edit}`));
      proof.expect(
        "a completed edit still needs acceptance",
        dispatches(afterEdit) === 0 &&
          (await itemReadiness(paws.paws.store, afterEdit, "start")) === "blocked",
        review,
      );
      await paws.send("/api/work/local-change", { itemId: edit, ...review, newBranch: "labels" });
      await complete(afterEdit);
      const response = await start("Count the widgets");
      const afterAnswer = await follow(response);
      await complete(afterAnswer);
      await wait("the host retires its last VM", async () => host.idle());
      const check = async (when: string) => {
        const { relations, held } = await detail();
        const state = (await read(waiting)).state;
        const counts = [waiting, afterEdit, afterAnswer].map(dispatches);
        proof.expect(
          "each dependent ran once " + when,
          (await read(edit)).deliveredHead === review.headSha &&
            (await read(response)).state === "completed" &&
            Bun.deepEquals(counts, [1, 1, 1]) &&
            state === "completed" &&
            !held &&
            relations?.readiness === "finished" &&
            Bun.deepEquals(relations.dependsOn, [blocker]) &&
            relations.blocking.length === 0,
          { counts, state, held, relations },
        );
      };
      await check("before restart");
      await host.whileIdle(async () => {
        await paws.paws.stop();
        paws = await openPaws(env);
      });
      await check("after restart");
      network.expectNoCodeHostOrTracker(proof);
      proof.expect("the host reported no failures", host.failures.length === 0, host.failures);
    } finally {
      for (const close of closers) await close();
      network.restore();
    }
  },
} satisfies Proof;
