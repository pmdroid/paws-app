import { expect, test } from "bun:test";
import {
  beginImplementRun,
  getEvidence,
  saveEvidence,
  insertQueuedItem,
  setCurrentRun,
} from "../db";
import type { AcceptedEvidence } from "../closeout-spec";
import { tempStore } from "../../test/pglite";
import { attempt, stage } from "../../test/stage-fixture";
import { BUILTIN_VERIFY_STAGES, closeoutStages, verifyRegistrations } from "./verify-stages";

type Stages = ReturnType<typeof closeoutStages>;
async function usable(stages: Stages, name: string, config: { count?: number | string } = {}) {
  const found = await stages.resolve(name, config, "shelves");
  if ("hold" in found) throw new Error(found.hold);
  return found;
}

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
    const work = closeoutStages([{ plugin: { ...plugin, phase: "work" } }], host);
    await expect(usable(work, name)).rejects.toThrow("isn't installed");
    expect(() => verifyRegistrations([entry], [entry])).toThrow("Two verify stages are named");
    await expect(usable(stages, name, { count: "bad" })).rejects.toThrow(
      "doesn't accept this check's settings",
    );
    const candidate = {
      base: attempt.base,
      head: attempt.head,
      policyDigest: attempt.policyDigest,
      itemId: "widget-check",
      binding: "e".repeat(64),
    };
    const none = () => ({ state: "skipped" as const });
    const facts = { changes: async () => [], reviews: () => [] };
    const resolved = await usable(stages, name, { count: 7 });
    expect(resolved.displayName).toBe("Widget audit");
    expect(resolved.inputDigests.scenario).toBe(scenario);
    expect((await resolved.run(candidate, none, facts)).kind).toBe("pass");
    await expect(resolved.run({ ...candidate, head: "c".repeat(40) }, none, facts)).rejects.toThrow(
      "Obsolete verifier candidate",
    );
    scenario = "2".repeat(64);
    expect((await usable(stages, name, { count: 7 })).inputDigests).not.toEqual(
      resolved.inputDigests,
    );
    const capture = stage(["storeEvidence"], async (_input, ctx) => ({
      kind: "pass",
      evidence: [await ctx.storeEvidence({ displayName: "Shelf", source: new Blob(["proof"]) })],
    }));
    const withEvidence = closeoutStages([{ plugin: capture }], {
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
    });
    expect(await (await usable(withEvidence, name)).run(candidate, none, facts)).toMatchObject({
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
    await expect(usable(stages, name)).rejects.toThrow("Obsolete verification run");
  } finally {
    await close();
  }
});

test("a check whose plugin can't run says which plugin it needs and why", async () => {
  const { db, close } = await tempStore();
  try {
    const row = await insertQueuedItem(db, { id: attempt.itemId, branchName: attempt.branch });
    const { item } = await beginImplementRun(db, row.id, 1);
    const host = {
      store: db,
      item,
      repository: attempt.repository,
      base: attempt.base,
      head: attempt.head,
      async assertCurrent() {},
    };
    const pass = async () => ({ kind: "pass" as const, evidence: [] });
    const stages = [{ plugin: stage([], pass) }];
    const name = "verify-widgets";
    const hold = (found: Stages, id = name) => found.resolve(id, {}, "shelves");

    expect(await hold(closeoutStages(stages, host), "audit")).toEqual({
      hold: "shelves needs the audit plugin, which isn't installed.",
    });
    expect(
      await hold(
        closeoutStages([], { ...host, missing: async () => "which didn't start: Broken." }),
      ),
    ).toEqual({ hold: "shelves needs the verify-widgets plugin, which didn't start: Broken." });
    expect(await hold(closeoutStages(BUILTIN_VERIFY_STAGES, host), "checks")).toEqual({
      hold: "shelves needs the checks plugin, which needs readCheckResults and runChecks. Paws can't give a check that yet.",
    });
    expect(
      await hold(closeoutStages([{ plugin: stage(["storeEvidence"], pass) }], host)),
    ).toMatchObject({ hold: expect.stringContaining("saves evidence") });
    expect(await closeoutStages(stages, host).resolve(name, { count: "two" }, "shelves")).toEqual({
      hold: "shelves needs the verify-widgets plugin, which doesn't accept this check's settings. Correct them on main.",
    });
  } finally {
    await close();
  }
});

test("a check reads only the agent's files of its own work item and commit, in the recorded order", async () => {
  const { db, close } = await tempStore();
  try {
    const row = await insertQueuedItem(db, { id: attempt.itemId, branchName: attempt.branch });
    await insertQueuedItem(db, { id: "other", branchName: "paws/other" });
    const { item, run } = await beginImplementRun(db, row.id, 1);
    const files = {
      second: {},
      first: { mediaType: "video/webm" as const },
      foreign: { itemId: "other" },
      older: { headCommit: "c".repeat(40) },
    };
    for (const [index, [id, of]] of Object.entries(files).entries())
      await saveEvidence(db, {
        id,
        itemId: item.id,
        runId: run.id,
        checkId: "visual-proof",
        attempt: 1,
        displayName: `${id} file`,
        headCommit: attempt.head,
        mediaType: "image/png",
        sizeBytes: 1,
        sha256: String(index).repeat(64),
        createdAt: index,
        ...of,
      });
    const seen: unknown[] = [];
    const plugin = stage(["readAgentEvidence"], async (_input, context) => {
      seen.push(await context.readAgentEvidence("visual-proof"));
      return { kind: "pass", evidence: [] };
    });
    const stages = closeoutStages([{ plugin }], {
      store: db,
      item,
      repository: attempt.repository,
      base: attempt.base,
      head: attempt.head,
      async assertCurrent() {},
    });
    const read = async (accepted: AcceptedEvidence) => {
      const { base, head, policyDigest } = attempt;
      const check = await usable(stages, plugin.definition.name);
      await check.run(
        { base, head, policyDigest, itemId: "look", binding: "e".repeat(64) },
        (id) => {
          expect(id).toBe("visual-proof");
          return accepted;
        },
        { changes: async () => [], reviews: () => [] },
      );
      return seen.pop();
    };
    const ready = (...ids: string[]) => read({ state: "ready", ids });

    expect(await read({ state: "skipped" })).toEqual({ state: "skipped" });
    const missing = { state: "unavailable" as const, reason: "0 of 1 screenshot published" };
    expect(await read(missing)).toEqual(missing);
    expect(await ready()).toEqual({ state: "ready", files: [] });
    expect(await ready("second", "first")).toEqual({
      state: "ready",
      files: [
        { id: "second", name: "second file", mediaType: "image/png", sha256: "0".repeat(64) },
        { id: "first", name: "first file", mediaType: "video/webm", sha256: "1".repeat(64) },
      ],
    });
    const gone = { state: "unavailable", reason: "Paws no longer has one of the files" };
    expect(await ready("second", "foreign")).toEqual(gone);
    expect(await ready("second", "deleted")).toEqual(gone);
    expect(await ready("second", "older")).toEqual({
      state: "unavailable",
      reason: "one of the files is from another commit",
    });
  } finally {
    await close();
  }
});
