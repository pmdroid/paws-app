import { getTaskModeSteps, getWorkItemSteps, sessionActivitySteps } from "../../src/db";
import { parseIssueListResponse } from "../../src/dashboard/src/contract";
import { startServer } from "../../src/server";
import { saveAndStartWorkSteps, WORK_ARCHIVE_PATH } from "../../src/work-start";
import {
  createWorkspaceAccess,
  issueWorkspaceSession,
  workspaceSessionCookie,
} from "../../src/workspace";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import type { Proof } from "./harness";

const ANSWER = "Paws retries a failed check three times, then asks.";

export default {
  covers: [
    "src/work-start/**",
    "src/loop/orchestrator.ts",
    "src/db/tasks.ts",
    "src/db/session-activity.ts",
    "src/db/work-archive.ts",
    "src/db/drizzle-pg/0186_work_item_archive.sql",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue, saved as an answer, runs one answer turn. Its answer is the response on its Paws session, and no pull request opens. The finished item can then be archived and restored with its key and history intact.",
  linearTaskModes: true,
  agent(input) {
    if (input.purpose !== "answer") return [];
    return [
      {
        type: "update",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: ANSWER } },
      },
    ];
  },
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-answer",
        title: "Explain the retry policy",
        brief: "How often does Paws retry a failed check?",
        mode: "answer",
      }),
    );
    proof.expect("the work starts with no repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor("the answer settles", async () =>
      ["completed", "failed", "manual", "cancelled", "awaiting_input"].includes(
        (await state()) ?? "",
      ),
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the answer completed the work", item.state === "completed", {
      state: item.state,
    });
    proof.expect(
      "the saved mode stayed answer",
      (await proof.store.run((q) => getTaskModeSteps(q, itemId))) === "answer",
    );
    const purposes = proof.launches.map((launch) => launch.purpose);
    proof.expect(
      "one answer turn ran, with no classification and no code turn",
      purposes.includes("answer") &&
        !purposes.includes("classify") &&
        !purposes.includes("implement"),
      purposes,
    );
    const activity = await proof.store.run((q) =>
      sessionActivitySteps(q, { itemId, sessionIds: [item.sessionId] }),
    );
    const responses = activity.filter((entry) => entry.kind === "response");
    proof.expect(
      "the Paws session shows the answer as its response",
      responses.length === 1 &&
        responses[0]!.body.includes(ANSWER) &&
        responses[0]!.sessionId === item.sessionId,
      activity,
    );
    const reservation = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(),
    });
    const port = reservation.port!;
    await reservation.stop(true);
    const origin = `http://127.0.0.1:${port}`;
    const server = startServer({
      hostname: "127.0.0.1",
      port,
      db: proof.store,
      workspaceAccess: createWorkspaceAccess({
        store: proof.store,
        publicUrl: origin,
        clientId: "proof",
        installedOrganization: null,
      }),
    });
    await Promise.resolve();
    try {
      const { token, session } = await issueWorkspaceSession(proof.store, {
        workspaceId: WORKSPACE,
        userId: ADMIN,
        now: Date.now(),
      });
      const cookie = workspaceSessionCookie(token).split(";")[0]!;
      const writeHeaders = {
        "content-type": "application/json",
        origin,
        "x-paws-csrf": session.csrfToken,
        cookie,
      };
      const archiveUrl = `${origin}${WORK_ARCHIVE_PATH}`;
      const deniedList = await fetch(`${origin}/api/issues`, {
        headers: { accept: "application/json" },
      });
      proof.expect(
        "an unauthenticated Issues read is refused",
        deniedList.status === 401,
        deniedList.status,
      );
      const deniedArchive = await fetch(archiveUrl, {
        method: "PUT",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ itemId: item.key, version: item.version, archived: true }),
      });
      proof.expect(
        "an unauthenticated archive request is refused",
        deniedArchive.status === 401,
        deniedArchive.status,
      );
      const readIssues = async () => {
        const response = await fetch(`${origin}/api/issues`, {
          headers: { accept: "application/json", cookie },
        });
        const parsed = parseIssueListResponse(await response.json());
        if (!parsed.ok) throw new Error(parsed.error);
        return { status: response.status, issues: parsed.response.issues };
      };
      const before = await readIssues();
      const beforeEntry = before.issues.find((issue) => issue.id === item.key);
      proof.expect(
        "signed-in Issues lists the finished native item with Archive offered",
        before.status === 200 &&
          beforeEntry?.archivable === true &&
          beforeEntry.archivedAt === undefined,
        beforeEntry,
      );
      if (beforeEntry === undefined) return;
      const first = await fetch(archiveUrl, {
        method: "PUT",
        headers: writeHeaders,
        body: JSON.stringify({
          itemId: beforeEntry.id,
          version: beforeEntry.version,
          archived: true,
        }),
      });
      const archived = (await first.json()) as {
        itemId: string;
        archived: boolean;
        version: number;
      };
      proof.expect(
        "the first archive request succeeds",
        first.status === 200 && archived.archived && archived.itemId === itemId,
        archived,
      );
      const archivedList = await readIssues();
      const archivedEntry = archivedList.issues.find((issue) => issue.id === item.key);
      proof.expect(
        "archived work stays discoverable in Issues under its original key",
        archivedList.status === 200 &&
          archivedEntry?.id === beforeEntry.id &&
          archivedEntry.archivedAt !== undefined &&
          archivedEntry.version === archived.version,
        archivedEntry,
      );
      if (archivedEntry === undefined) return;
      const restored = await fetch(archiveUrl, {
        method: "PUT",
        headers: writeHeaders,
        body: JSON.stringify({
          itemId: archivedEntry.id,
          version: archivedEntry.version,
          archived: false,
        }),
      });
      const restoredList = await readIssues();
      const restoredEntry = restoredList.issues.find((issue) => issue.id === item.key);
      const matching = restoredList.issues.filter(
        (issue) => issue.title === "Explain the retry policy",
      );
      const after = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
      proof.expect(
        "restore keeps the one original key and completed state",
        restored.status === 200 &&
          restoredList.status === 200 &&
          restoredEntry?.id === beforeEntry.id &&
          restoredEntry.archivedAt === undefined &&
          restoredEntry.state === "completed" &&
          matching.length === 1 &&
          matching[0]?.id === item.key &&
          after.key === item.key &&
          after.state === "completed" &&
          after.archivedAt === null,
        { status: restored.status, restoredEntry, matching, key: after.key, state: after.state },
      );
    } finally {
      await server.stop(true);
    }
    proof.expect("no pull request opened", proof.github.opened.length === 0, proof.github.opened);
    await proof.flushLinear();
    proof.expect(
      "nothing was posted to Linear",
      proof.linear.progress.length === 0 && proof.linear.questions.length === 0,
      { progress: proof.linear.progress, questions: proof.linear.questions },
    );
  },
} satisfies Proof;
