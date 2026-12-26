import { spyOn } from "bun:test";
import * as git from "../src/git";
import { strict as assert } from "node:assert";
import * as data from "../src/db";

export async function chooseAgent(
  db: data.Db,
  workspaceId: string,
  userId: string,
  agent = "claude",
) {
  const who = { workspaceId, userId };
  const { revision } = await db.run((q) => data.workspaceAgentChoiceSteps(q, workspaceId));
  const input = { agent, revision };
  const now = Date.now();
  const status = await db.transaction((q) => data.chooseWorkspaceAgentSteps(q, who, input, now));
  assert.equal(status, 200);
}

// Why: The restart and pull request fixtures use a migrated profile with a pinned model.
export async function pinFixtureModel(
  db: data.Db,
  workspaceId: string,
  userId: string,
  remoteUrl: string,
  origin: string,
) {
  // Why: Upstream reads use the publication client independently of the ACP Git fake.
  const local = git.defaultGitExec();
  spyOn(git, "defaultGitExec").mockImplementation(
    () => (args, options) =>
      local(
        args.map((arg) => (arg === remoteUrl ? origin : arg)),
        { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: "file" } },
      ),
  );
  await chooseAgent(db, workspaceId, userId);
  const profile = { agent: "claude", model: "implement-model" };
  const saved = JSON.stringify({ version: 2, profile });
  await data.updateSetting(db, "workspace-implementer:" + workspaceId, () => saved);
}
