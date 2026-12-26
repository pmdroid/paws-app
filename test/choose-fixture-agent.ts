import { strict as assert } from "node:assert";
import {
  chooseWorkspaceAgentSteps,
  workspaceAgentChoiceSteps,
  updateSetting,
  type Db,
} from "../src/db";

export async function chooseAgent(db: Db, workspaceId: string, userId: string, agent = "claude") {
  const who = { workspaceId, userId };
  const { revision } = await db.run((q) => workspaceAgentChoiceSteps(q, workspaceId));
  const input = { agent, revision };
  const status = await db.transaction((q) => chooseWorkspaceAgentSteps(q, who, input, Date.now()));
  assert.equal(status, 200);
}

// Why: The restart and pull request fixtures use a migrated profile with a pinned model.
export async function pinFixtureModel(db: Db, workspaceId: string, userId: string) {
  await chooseAgent(db, workspaceId, userId);
  const profile = { agent: "claude", model: "implement-model" };
  const saved = JSON.stringify({ version: 2, profile });
  await updateSetting(db, "workspace-implementer:" + workspaceId, () => saved);
}
