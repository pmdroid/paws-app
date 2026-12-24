import { expect, test } from "bun:test";
import {
  beginImplementRun,
  getEvidence,
  saveEvidence,
  insertQueuedItem,
  setCurrentRun,
} from "../db";
import { tempStore } from "../../test/pglite";
import { attempt, stage } from "../../test/stage-fixture";
import { closeoutStages } from "./verify-stages";

test("verify registration pins trusted inputs and refuses invalid configuration, missing capabilities and stale owners", async () => {
  const { db, close } = await tempStore();
  try {
    const row = await insertQueuedItem(db, { id: attempt.itemId, branchName: attempt.branch });
    const { item, run } = await beginImplementRun(db, row.id, 1);
    const host = {
      store: db,
      item,
      repository: attempt.repository,
      base: attempt.base,
      head: attempt.head,
      async assertCurrent() {},
    };
    let scenario = "1".repeat(64);
    const plugin = stage([], async (input) => {
      expect(input).toMatchObject({
        itemId: item.id,
        attemptId: run.id,
        scenarioDigest: scenario,
        config: { count: 7 },
        round: 1,
      });
      return { kind: "pass", evidence: [] };
    });
    const entry = {
      plugin,
      displayName: "Widget audit",
      approvedScenarioDigest: async () => scenario,
    };
    const name = plugin.definition.name;
    const stages = closeoutStages([entry], host);
    await expect(stages.resolve("unknown", {})).rejects.toThrow("registered verify stage");
    await expect(closeoutStages([entry, entry], host).resolve(name, {})).rejects.toThrow(
      "registered verify stage",
    );
    await expect(
      closeoutStages([{ plugin: { ...plugin, phase: "work" } }], host).resolve(name, {}),
    ).rejects.toThrow("registered verify stage");
    await expect(stages.resolve(name, { count: "bad" })).rejects.toThrow("invalid startup config");
    const candidate = {
      base: attempt.base,
      head: attempt.head,
      policyDigest: attempt.policyDigest,
      itemId: "widget-check",
    };
    const resolved = await stages.resolve(name, { count: 7 });
    expect(resolved.displayName).toBe("Widget audit");
    expect(resolved.inputDigests.scenario).toBe(scenario);
    expect((await resolved.run(candidate)).kind).toBe("pass");
    await expect(resolved.run({ ...candidate, head: "c".repeat(40) })).rejects.toThrow(
      "Obsolete verifier candidate",
    );
    scenario = "2".repeat(64);
    expect((await stages.resolve(name, { count: 7 })).inputDigests).not.toEqual(
      resolved.inputDigests,
    );
    const missing = await closeoutStages(
      [{ plugin: stage(["storeEvidence"], plugin.run) }],
      host,
    ).resolve(name, {});
    await expect(missing.run(candidate)).rejects.toThrow("cannot use storeEvidence");
    const capture = stage(["storeEvidence"], async (_input, ctx) => ({
      kind: "pass",
      evidence: [await ctx.storeEvidence({ displayName: "Shelf", source: new Blob(["proof"]) })],
    }));
    const withEvidence = await closeoutStages([{ plugin: capture }], {
      ...host,
      evidence: {
        async save({ source: _, ...metadata }) {
          await saveEvidence(db, {
            ...metadata,
            id: "ev",
            sha256: "d".repeat(64),
            mediaType: "image/png",
            sizeBytes: 5,
            createdAt: 3,
          });
          return { id: "ev" };
        },
      },
    }).resolve(name, {});
    expect(await withEvidence.run(candidate)).toMatchObject({
      kind: "pass",
      evidence: [{ id: "ev" }],
    });
    expect(await getEvidence(db, "ev")).toMatchObject({
      checkId: candidate.itemId,
      itemId: item.id,
      runId: run.id,
      headCommit: candidate.head,
    });
    await setCurrentRun(db, item.id, null);
    await expect(stages.resolve(name, {})).rejects.toThrow("Obsolete verification run");
  } finally {
    await close();
  }
});
