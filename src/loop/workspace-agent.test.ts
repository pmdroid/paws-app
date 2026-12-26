import { expect, test } from "bun:test";
import {
  enqueueJobSteps,
  insertRunSteps,
  insertRunProfileIfMissingSteps,
  setCurrentRunSteps,
  chooseWorkspaceAgentSteps,
  postgresDb,
  workspaceAgentChoiceSteps,
  saveTaskMode,
} from "../db";
import { JOB_KIND } from "../core";
import { loadSettings, useMemorySettings } from "../config";
import { tempHome } from "../../test/helpers";
import { itemRunnersSteps } from "./issue-vm-placement";
import { queueWaitingFor } from "./queue-waiting-for";
import { itemAgentSteps, unsupportedProviderCommand } from "./workspace-agent";
import { tempStore } from "../../test/pglite";
import { workspaceWithRunners, NOW } from "../../test/runner-slot-fixture";

test("pending work waits for a choice and never switches agents after removal", async () => {
  const { db, close } = await tempStore();
  try {
    const { workspace, userId, queue } = await workspaceWithRunners(db);
    await queue("pending");
    await queue("fresh");
    const ids: string[] = [];
    let invalid = false;
    const store = postgresDb(db.orm, undefined, undefined, undefined, (workspaceId) =>
      workspaceId === workspace.id
        ? ids.map((id) => ({
            id,
            label: id,
            version: "1.0.0",
            program: invalid ? null : undefined,
          }))
        : [],
    );
    const read = (id = "pending") => store.transaction((q) => itemAgentSteps(q, id));
    const home = tempHome();
    useMemorySettings(home);
    const blocked = (): never => {
      throw new Error("No fallback may run");
    };
    const missing = async (itemId = "pending") => {
      const result = await store.transaction((q) =>
        itemRunnersSteps(
          {
            admissionProfilesSteps: blocked,
            repositoryAdmissions: new Map(),
            now: () => NOW,
          },
          q,
          itemId,
          blocked,
          loadSettings(home),
          new Map(),
        ),
      );
      return queueWaitingFor(result, false, "").text;
    };
    expect(await missing()).toBe("Add a coding agent");
    ids.push("sample", "codex");
    expect(await missing()).toContain("admin");
    ids.pop();
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    invalid = true;
    expect(await missing()).toContain("cannot launch sample");
    expect((await store.run((q) => workspaceAgentChoiceSteps(q, workspace.id))).reason).toContain(
      "cannot launch sample",
    );
    invalid = false;
    for (const mode of ["answer", "artifact", "plan"] as const) {
      await queue(mode);
      await saveTaskMode(store, mode, mode);
      expect(await missing(mode)).toContain("cannot use sample for " + mode + " tasks");
    }
    expect(unsupportedProviderCommand("sample", "probe")).toContain("independent review");
    expect(unsupportedProviderCommand("codex", "probe")).toBeNull();
    ids.push("codex");
    const { revision } = await store.run((q) => workspaceAgentChoiceSteps(q, workspace.id));
    expect(
      await store.transaction((q) =>
        chooseWorkspaceAgentSteps(
          q,
          { workspaceId: workspace.id, userId },
          { agent: "codex", revision },
          NOW,
        ),
      ),
    ).toBe(200);
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    ids.shift();
    expect(await missing()).toBe("Agent not installed: sample");
    await saveTaskMode(store, "fresh", "answer");
    expect(await read("fresh")).toMatchObject({ profile: { agent: "codex", model: null } });
    await store.transaction(function* (q) {
      const row = yield* insertRunSteps(q, { itemId: "fresh", agent: "claude", now: NOW });
      yield* setCurrentRunSteps(q, "fresh", row.id);
      const profiles = { implementer: { agent: "claude", model: null } };
      const sources = { implementer: "repository" };
      yield* insertRunProfileIfMissingSteps(q, row.id, { profiles, sources }, NOW);
    });
    expect(await missing("fresh")).toBe("Agent not installed: claude");
    ids.push("sample");
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    ids.pop();
    const override = { agent: "codex", model: "kept" };
    await store.transaction(function* (q) {
      const run = yield* insertRunSteps(q, { itemId: "pending", agent: "codex", now: NOW });
      yield* setCurrentRunSteps(q, "pending", run.id);
      yield* insertRunProfileIfMissingSteps(
        q,
        run.id,
        { profiles: { implementer: override }, sources: { implementer: "override" } },
        NOW,
      );
    });
    expect(await read()).toMatchObject({ profile: override });
    await queue("retired");
    await store.transaction(function* (q) {
      const row = yield* insertRunSteps(q, { itemId: "retired", agent: "grok", now: NOW });
      yield* setCurrentRunSteps(q, "retired", row.id);
      yield* insertRunProfileIfMissingSteps(
        q,
        row.id,
        { profiles: { implementer: { agent: "grok", model: null } } },
        NOW,
      );
    });
    expect(await read("retired")).toMatchObject({ profile: null, retired: true });
    ids.push("claude");
    await store.transaction((q) =>
      enqueueJobSteps(q, {
        queue: JOB_KIND.resume,
        payload: { itemId: "retired", handoff: "Continue", recoveryAgent: "claude" },
        now: NOW + 1,
      }),
    );
    expect(await read("retired")).toMatchObject({ profile: { agent: "claude", model: null } });
    ids.pop();
    expect(await read("retired")).toMatchObject({ reason: "Agent not installed: claude" });
  } finally {
    await close();
  }
});
