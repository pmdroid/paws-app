import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyRunnerCloseoutStepSteps,
  beginImplementRun,
  ensureCloseoutProgress,
  enterMergeQueue,
  insertQueuedItem,
} from "../src/db";
import { trackCommandOutput, type LiveCommandOutput } from "../src/closeout-spec/command-output";
import { openExecutionJournal } from "../src/runner-journal";
import { tempStore } from "./pglite";
import { parseIssueDetailResponse } from "../src/dashboard/src/contract";
import { handleStatusRequest } from "../src/dashboard/src/server/handler";

test("a runner check's partial output reaches the scoped issue API before the command exits", async () => {
  const store = await tempStore();
  const root = mkdtempSync(join(tmpdir(), "paws-live-test-"));
  const journal = openExecutionJournal(root);
  try {
    const now = Date.now();
    const issue = await insertQueuedItem(store.db, { id: "TEST-1", sessionKey: "owner", now });
    const base = "a".repeat(40);
    const head = "b".repeat(40);
    await beginImplementRun(store.db, issue.id, now);
    await enterMergeQueue(store.db, issue.id, {
      phase: "merge_queue",
      baseSha: base,
      wipCommit: head,
    });
    await ensureCloseoutProgress(
      store.db,
      issue.id,
      {
        taskId: issue.id,
        base,
        head,
        policyDigest: "sha256:policy",
        policyPath: null,
      },
      now,
      false,
    );
    const execution = journal.admit(
      {
        id: "command",
        type: "run",
        runnerId: "runner",
        workspaceId: "workspace",
        issuedAt: now,
        expiresAt: now + 60_000,
        runId: "run",
        itemId: issue.id,
        generation: 1,
        repository: {
          owner: "owner",
          repo: "repo",
          remoteUrl: "https://github.com/owner/repo.git",
          baseSha: base,
        },
        profile: { agent: "codex", model: null },
        prompt: "Synthetic check",
      },
      now,
    )!;
    const check = {
      head,
      id: "test",
      kind: "command" as const,
      command: "synthetic",
      attempt: 1,
      maxAttempts: 1,
    };
    const started = `${JSON.stringify({ type: "closeout", progress: { type: "started", ...check } })}\n`;
    await journal.ingest(execution.id, Buffer.from(started));
    await deliver();
    async function deliver() {
      for (const row of journal.pending(execution.id)) {
        if (row.event.type !== "closeout" || row.event.progress.type === "report") continue;
        const progress = row.event.progress;
        await store.db.transaction((q) =>
          applyRunnerCloseoutStepSteps(q, issue.id, head, progress, Date.now()),
        );
      }
    }
    const getIssue = (reader: string) =>
      handleStatusRequest(new Request("http://127.0.0.1/api/issues/TEST-1"), {
        store: store.db,
        sessionIds: [reader],
        env: { PAWS_API_KEY: "synthetic-host-key" },
      });
    async function readCheck() {
      const response = (await getIssue("owner"))!;
      expect(response.status).toBe(200);
      const parsed = parseIssueDetailResponse(await response.json());
      if (!parsed.ok) throw new Error("Invalid issue response");
      return parsed.response.verdicts[0]?.attempts?.[0]?.checks[0];
    }
    expect(await readCheck()).toMatchObject({ state: "running", liveTail: null });
    const { promise, resolve } = Promise.withResolvers<LiveCommandOutput>();
    const output = trackCommandOutput(resolve);
    const stop = output.watch();
    const child = spawn("sh", ["-c", "printf 'checking synthetic-host-key'; read answer"], {
      env: {},
    });
    const exited = once(child, "exit");
    child.stdout.on("data", output.stream());
    try {
      const snapshot = Buffer.from(
        JSON.stringify({
          type: "closeout",
          progress: { type: "output", ...check, ...(await signalTimeout(promise)) },
        }),
      );
      const marker = JSON.stringify({
        type: "closeout_output",
        sha256: createHash("sha256").update(snapshot).digest("hex"),
      });
      // Why: Deliver only the new snapshot to avoid replaying the start row in this test.
      await journal.ingest(execution.id, Buffer.from(`${started}${marker}\n`), () => snapshot);
      const last = journal.pending(execution.id).at(-1)?.event;
      if (last?.type !== "closeout" || last.progress.type !== "output")
        throw new Error("No live output was delivered from the runner journal");
      const progress = last.progress;
      await store.db.transaction((q) =>
        applyRunnerCloseoutStepSteps(q, issue.id, head, progress, Date.now()),
      );
      expect(await readCheck()).toMatchObject({
        state: "running",
        liveTail: "checking [redacted]",
      });
      expect(child.exitCode).toBeNull();
      expect((await getIssue("another-session"))?.status).toBe(404);
    } finally {
      stop();
      child.stdin.end("\n");
      await exited;
    }
  } finally {
    journal.close();
    rmSync(root, { recursive: true, force: true });
    await store.close();
  }
}, 25_000);

async function signalTimeout<T>(value: Promise<T>): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error("No live check output within 10 seconds")),
    10_000,
  );
  try {
    return await Promise.race([value, promise]);
  } finally {
    clearTimeout(timer);
  }
}
