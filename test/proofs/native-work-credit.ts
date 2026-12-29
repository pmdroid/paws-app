import { join } from "node:path";
import { git } from "../../src/acp";
import { getItemRunCommitPolicySteps, getWorkItemSteps, standaloneTeamId } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { commitSessionForItem, delegatorCommitCredit } from "../../src/workspace";
import type { Proof } from "./harness";

const WORKSPACE = "01JZSTANDALONECREDIT00000W";
const ADA = "01JZSTANDALONECREDIT00000U";
const BOT = {
  login: "paws-test[bot]",
  name: "Paws",
  email: "88+paws-test[bot]@users.noreply.github.com",
};
const COAUTHOR = "Co-authored-by: Ada Lovelace <7+ada@users.noreply.github.com>";

export default {
  covers: [
    "src/workspace/commit-attribution.ts",
    "src/workspace/commit-session.ts",
    "src/core/commit-policy.ts",
    "src/db/github-attribution.ts",
    "src/db/work-start.ts",
    "src/work-start/**",
  ],
  summary:
    "A member of a workspace with no Linear organization, signed in with GitHub, starts work in Paws. The work merges, and its commit on main credits them as co-author with their GitHub no-reply address and names the work item in one session line.",
  agent: (input) =>
    input.purpose === "implement"
      ? [
          { type: "fs_write", path: join(input.worktree, "widgets.txt"), content: "12\n" },
          { type: "terminal", command: "git", args: ["add", "widgets.txt"], cwd: input.worktree },
          {
            type: "terminal",
            command: "git",
            args: ["commit", "-q", "-m", "Count widgets per shelf", "-m", COAUTHOR],
            cwd: input.worktree,
          },
        ]
      : [],
  commitPolicyForItem: (db) => async (item) => ({
    bot: BOT,
    credit: await delegatorCommitCredit(db, item.id),
    session: await commitSessionForItem(item.id, {
      publicUrl: "https://paws.example.com",
      readConfig: async () => ({}),
      isPrivate: async () => true,
    }),
  }),
  async run(proof) {
    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: 1 }),
      );
      // Invariant: A GitHub sign-in stores the account's no-reply address, never a private one.
      yield* q.exec(
        q.orm.insert(q.t.workspaceUser).values({
          id: ADA,
          linearUserId: null,
          githubId: 7,
          name: "Ada Lovelace",
          email: "7+ada@users.noreply.github.com",
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: WORKSPACE,
          userId: ADA,
          role: "admin",
          source: "invite",
          active: 1,
          checkedAt: Date.now(),
        }),
      );
      yield* q.exec(
        q.orm
          .insert(q.t.workspaceUserTeam)
          .values({ workspaceId: WORKSPACE, userId: ADA, teamId: standaloneTeamId(WORKSPACE) }),
      );
      yield* q.exec(
        q.orm.insert(q.t.repositoryCatalog).values({
          repository: "acme/widgets",
          owner: "acme",
          repo: "widgets",
          remoteUrl: proof.origin,
          defaultBranch: "main",
          refreshedAt: Date.now(),
        }),
      );
      yield* q.exec(
        q.orm.insert(q.t.workspaceRepository).values({
          workspaceId: WORKSPACE,
          teamId: standaloneTeamId(WORKSPACE),
          repository: "acme/widgets",
        }),
      );
    });
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADA },
        idempotencyKey: "native-work-credit",
        title: "Count widgets per shelf",
        brief: "Count the widgets on each shelf.",
        repository: "acme/widgets",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor(
      "the work started in Paws is merged",
      async () => ["merged", "failed", "manual", "cancelled"].includes((await state()) ?? ""),
      120_000,
    );
    proof.expect("the work started in Paws merged", (await state()) === "merged", {
      state: await state(),
    });
    const policy = await proof.store.run((q) => getItemRunCommitPolicySteps(q, itemId));
    proof.expect(
      "the run's commit policy credits the starter's GitHub sign-in",
      policy?.credit?.login === "ada" && policy.credit.email === "7+ada@users.noreply.github.com",
      { credit: policy?.credit ?? null },
    );
    const message = await git(["-C", proof.origin, "log", "-1", "--format=%B", "main"]);
    proof.expect(
      "the merged commit on main credits the person who started the work",
      message.split("\n").includes(COAUTHOR),
      { message },
    );
    const squash = proof.github.squashMessages.at(-1) ?? "";
    const session = `Paws-Session: https://paws.example.com/dashboard/issues/${itemId}`;
    proof.expect(
      "the squash message names the work item once, in the same last block as the credit",
      squash.trimEnd().endsWith(`\n\n${COAUTHOR}\n${session}`) &&
        squash.split("Paws-Session:").length === 2,
      { squash },
    );
    const author = await git(["-C", proof.origin, "log", "-1", "--format=%an <%ae>", "main"]);
    proof.expect("no private address is written into the commit", !author.includes("ada@"), {
      author,
    });
  },
} satisfies Proof;
