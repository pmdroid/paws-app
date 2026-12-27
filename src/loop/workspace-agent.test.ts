import { chooseAgent } from "../../test/choose-fixture-agent";
import { expect, test } from "bun:test";
import * as records from "../db";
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
    const provider = (id: string) => {
      const program = invalid ? null : undefined;
      return { id, label: id, version: "1.0.0", program };
    };
    const registry = (id: string) => (id === workspace.id ? ids.map(provider) : []);
    const store = records.postgresDb(db.orm, undefined, undefined, undefined, registry);
    const read = (id = "pending") => store.transaction((q) => itemAgentSteps(q, id));
    const home = tempHome();
    useMemorySettings(home);
    const blocked = (): never => {
      throw new Error("No fallback may run");
    };
    const repositoryAdmissions = new Map();
    const state = { admissionProfilesSteps: blocked, repositoryAdmissions, now: () => NOW };
    const config = loadSettings(home);
    const missing = async (itemId = "pending") => {
      const result = await store.transaction((q) =>
        itemRunnersSteps(state, q, itemId, blocked, config, new Map()),
      );
      return queueWaitingFor(result, false, "").text;
    };
    expect(await missing()).toBe("Add a coding agent");
    ids.push("sample", "codex");
    expect(await missing()).toContain("admin");
    ids.pop();
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    ids.push("codex");
    expect(
      (await store.run((q) => records.workspaceAgentChoiceSteps(q, workspace.id))).selected,
    ).toEqual({ agent: "sample", model: null });
    ids.pop();
    invalid = true;
    expect(await missing()).toContain("cannot launch sample");
    expect(
      (await store.run((q) => records.workspaceAgentChoiceSteps(q, workspace.id))).reason,
    ).toContain("cannot launch sample");
    invalid = false;
    for (const mode of ["answer", "artifact", "plan"] as const) {
      await queue(mode);
      await records.saveTaskMode(store, mode, mode);
      expect(await missing(mode)).toContain("cannot use sample for " + mode + " tasks");
    }
    expect(unsupportedProviderCommand("sample", "probe")).toContain("independent review");
    expect(unsupportedProviderCommand("codex", "probe")).toBeNull();
    ids.push("codex");
    await chooseAgent(store, workspace.id, userId, "codex");
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    ids.shift();
    expect(await missing()).toBe("Agent not installed: sample");
    await records.saveTaskMode(store, "fresh", "answer");
    expect(await read("fresh")).toMatchObject({ profile: { agent: "codex", model: null } });
    const save = (itemId: string, agent: string, source: string, model: string | null = null) =>
      store.transaction(function* (q) {
        const row = yield* records.insertRunSteps(q, { itemId, agent, now: NOW });
        yield* records.setCurrentRunSteps(q, itemId, row.id);
        const profiles = { implementer: { agent, model } };
        const sources = { implementer: source };
        yield* records.insertRunProfileIfMissingSteps(q, row.id, { profiles, sources }, NOW);
      });
    await save("fresh", "claude", "repository");
    expect(await missing("fresh")).toBe("Agent not installed: claude");
    ids.push("sample");
    expect(await read()).toMatchObject({ profile: { agent: "sample", model: null } });
    ids.pop();
    await save("pending", "codex", "override", "kept");
    expect(await read()).toMatchObject({ profile: { agent: "codex", model: "kept" } });
    await queue("retired");
    await save("retired", "grok", "workspace");
    expect(await read("retired")).toMatchObject({ profile: null, retired: true });
    ids.push("claude");
    await store.transaction((q) =>
      records.enqueueJobSteps(q, {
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
