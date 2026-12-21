import { join } from "node:path";
import { git } from "../../src/acp";
import { getItemRunCommitPolicySteps, getWorkItemSteps, standaloneTeamId } from "../../src/db";
import { saveAndStartWorkSteps } from "../../src/work-start";
import { delegatorCommitCredit } from "../../src/workspace";
import type { Proof } from "./harness";

const WORKSPACE = "01JZSTANDALONECREDIT00000W";
const ADA = "01JZSTANDALONECREDIT00000U";
const BOT = { appId: "99", id: 88, login: "paws-test[bot]" };
const COAUTHOR = "Co-authored-by: Ada Lovelace <7+ada@users.noreply.github.com>";

export default {
  covers: [
    "src/workspace/commit-attribution.ts",
    "src/db/github-attribution.ts",
    "src/db/work-start.ts",
    "src/work-start/**",
  ],
  summary:
    "A member of a workspace with no Linear organization, signed in with GitHub, starts work in Paws. The work merges, and its commit on main credits them as co-author with their GitHub no-reply address.",
  // The agent follows its prompt: the App bot authors the commit, with the run's credit trailer.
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
  }),
  async run(proof) {
    // The workspace a GitHub sign-in claims: no Linear organization, one team, one member.
    await proof.store.transaction(function* (q) {
      yield* q.exec(
        q.orm
          .insert(q.t.workspace)
          .values({ id: WORKSPACE, linearOrganizationId: null, name: "Acme", createdAt: 1 }),
      );
      // A GitHub sign-in stores the account's no-reply address, never a private one.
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
        mode: "code",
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
    const author = await git(["-C", proof.origin, "log", "-1", "--format=%an <%ae>", "main"]);
    proof.expect("no private address is written into the commit", !author.includes("ada@"), {
      author,
    });
  },
} satisfies Proof;
