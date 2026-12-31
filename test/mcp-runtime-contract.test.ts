import {
  GetWorkOutput,
  ListWorkOutput,
  WorkSummarySchema,
} from "../packages/plugin-mcp-access/src/contract";
import { describe, expect, test } from "bun:test";
import { STALE_AFTER_MS, executionOf, summaryOf, waitOf } from "../src/outside-requests";
import { EXAMPLES, NOW } from "./mcp-runtime-fixtures";

const now = NOW.getTime();

describe("runtime MCP contract examples", () => {
  test("queued work waits for a slot and is not executing", () => {
    const work = summaryOf(EXAMPLES.queued, now);
    expect<unknown>(WorkSummarySchema.parse(work)).toEqual(work);
    expect(work.engine.state).toBe("queued");
    expect(work.execution).toMatchObject({ state: "waiting", proof: null, runner: null });
    expect(work.wait).toMatchObject({ kind: "slot" });
    expect(work.wait?.text).toContain("4 of 4 slots busy");
  });

  test("queued work whose issue VM is starting waits for that VM, not a slot", () => {
    const work = summaryOf(
      {
        ...EXAMPLES.queued,
        queue: undefined,
        held: { reason: "slot", blockers: ["Waiting for its issue VM to be created"] },
        doing: { kind: "vm", runners: [], since: EXAMPLES.queued.doing!.since },
      },
      now,
    );
    expect<unknown>(WorkSummarySchema.parse(work)).toEqual(work);
    expect(work.execution).toMatchObject({ state: "waiting", proof: null });
    expect(work.wait).toEqual({
      kind: "runner",
      text: "Waits for its issue VM to start.",
      until: null,
      blockers: ["Waiting for its issue VM to be created"],
    });
  });

  test("executing work names its runner and the lease that proves it", () => {
    const work = summaryOf(EXAMPLES.executing, now);
    expect(work.execution).toMatchObject({
      state: "executing",
      proof: "runner_lease",
      runner: "mac-mini-1",
      phase: "agent",
      evidence: { state: "fresh" },
    });
    expect(work.wait).toBeNull();
    expect(work.attempt).toEqual({
      attempt: 1,
      runId: "run-PAS-2",
      branch: "paws/pas-2",
      head: null,
    });
  });

  test("a usage limit is a quota wait with the reset time, not execution", () => {
    const work = summaryOf(EXAMPLES.quotaWait, now);
    expect(work.engine.state).toBe("running");
    expect(work.execution.state).toBe("waiting");
    expect(work.wait).toMatchObject({
      kind: "quota",
      until: new Date(now + 45 * 60_000).toISOString(),
    });
  });

  test("a missing runner is a capacity wait with Paws' own reason", () => {
    expect(waitOf(EXAMPLES.capacityWait)).toEqual({
      kind: "runner",
      text: "No runner for this repository is online.",
      until: null,
      blockers: [],
    });
    expect(executionOf(EXAMPLES.capacityWait, now).state).toBe("waiting");
  });

  test("an approval hold waits for a person and shows the question", () => {
    const work = summaryOf(EXAMPLES.approvalHold, now);
    expect(work.wait).toMatchObject({ kind: "person", text: "Approve the failed rule?" });
    expect(work.execution.state).toBe("waiting");
  });

  test("failed and merged work is finished, with no wait", () => {
    const failed = summaryOf(EXAMPLES.failed, now);
    expect(failed.engine.state).toBe("stopped");
    expect(failed.execution.state).toBe("finished");
    expect(failed.wait).toBeNull();
    const merged = summaryOf(EXAMPLES.merged, now);
    expect(merged.execution).toMatchObject({
      state: "finished",
      since: EXAMPLES.merged.pr?.mergedAt,
    });
    expect(merged.pullRequest).toMatchObject({ number: 42, state: "merged", ci: "passed" });
    expect(merged.repository).toBe("acme/platform");
    expect(merged.links.map((link) => link.label)).toEqual(["Dashboard", "Pull request"]);
  });

  test("a running row without a lease or claimed job is unknown, never executing", () => {
    const execution = executionOf(EXAMPLES.staleRunning, now);
    expect(execution).toEqual({
      state: "unknown",
      proof: null,
      runner: null,
      phase: null,
      since: null,
      evidence: { state: "unknown", observedAt: null, missing: ["execution"] },
    });
  });

  test("a live lease with no recent agent signal is executing on stale evidence", () => {
    const execution = executionOf(EXAMPLES.silentRunner, now);
    expect(execution.state).toBe("executing");
    expect(execution.evidence.state).toBe("stale");
    expect(Date.parse(execution.evidence.observedAt ?? "")).toBeLessThan(now - STALE_AFTER_MS);
  });

  test("a claimed job with no runner lease is executing by job claim", () => {
    const execution = executionOf(
      { ...EXAMPLES.executing, doing: { kind: "running", runners: [], since: null } },
      now,
    );
    expect(execution).toMatchObject({ state: "executing", proof: "job_claim", runner: null });
  });

  test("every example parses against the tool output schemas", () => {
    for (const item of Object.values(EXAMPLES)) {
      const work = summaryOf(item, now);
      ListWorkOutput.parse({
        generatedAt: NOW.toISOString(),
        evidence: work.execution.evidence,
        items: [work],
        nextCursor: null,
        truncated: false,
      });
      GetWorkOutput.parse({
        generatedAt: NOW.toISOString(),
        evidence: work.execution.evidence,
        work: { ...work, phase: null, blocks: [], followUps: [], closeout: null },
      });
    }
  });

  test("long titles and wait text are clipped to the contract's bound", () => {
    const work = summaryOf({ ...EXAMPLES.queued, title: "x".repeat(2000) }, now);
    expect(work.title.length).toBe(500);
    expect(WorkSummarySchema.safeParse(work).success).toBe(true);
  });
});
