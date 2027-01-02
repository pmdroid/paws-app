import { isAt } from "../../src/dashboard/src/work-place";
import { getWorkItemSteps } from "../../src/db";
import { parseIssueListResponse } from "../../src/dashboard/src/contract";
import { startServer } from "../../src/server";
import { saveAndStartWorkSteps, WORK_ARCHIVE_PATH } from "../../src/work-start";
import {
  createWorkspaceAccess,
  issueWorkspaceSession,
  workspaceSessionCookie,
} from "../../src/workspace";
import { ADMIN, seedStandaloneWorkspace, WORKSPACE } from "./fixtures/standalone-workspace";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";

export default {
  covers: [
    "src/work-start/**",
    "src/db/work-archive.ts",
    "src/db/drizzle-pg/0186_work_item_archive.sql",
    "test/proofs/fixtures/standalone-workspace.ts",
  ],
  summary:
    "Work started in Paws with no issue is merged. Members alone can then archive it, it stays in Issues under its key, and restoring it keeps its key and state.",
  agent: widgetAgent,
  async run(proof) {
    await seedStandaloneWorkspace(proof);
    const started = await proof.store.transaction((q) =>
      saveAndStartWorkSteps(q, {
        actor: { workspaceId: WORKSPACE, userId: ADMIN },
        idempotencyKey: "native-work-archive",
        title: "Sort widgets by colour",
        brief: "Sort the widget list by colour.",
        repository: "acme/widgets",
      }),
    );
    proof.expect("the work starts on the connected repository", started.ok, started);
    if (!started.ok) return;
    const itemId = started.item.id;
    await proof.dispatch();
    const state = async () =>
      (await proof.store.run((q) => getWorkItemSteps(q, itemId)))?.state ?? null;
    await proof.waitFor(
      "the work is merged",
      async () => ["merged", "failed", "manual", "cancelled"].includes((await state()) ?? ""),
      120_000,
    );
    const item = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
    proof.expect("the work merged", item.state === "merged", { state: item.state });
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
        (issue) => issue.title === "Sort widgets by colour",
      );
      const after = (await proof.store.run((q) => getWorkItemSteps(q, itemId)))!;
      proof.expect(
        "restore keeps the one original key and merged state",
        restored.status === 200 &&
          restoredList.status === 200 &&
          restoredEntry?.id === beforeEntry.id &&
          restoredEntry.archivedAt === undefined &&
          isAt(restoredEntry, "merged") &&
          matching.length === 1 &&
          matching[0]?.id === item.key &&
          after.key === item.key &&
          after.state === "merged" &&
          after.archivedAt === null,
        { status: restored.status, restoredEntry, matching, key: after.key, state: after.state },
      );
    } finally {
      await server.stop(true);
    }
    await proof.flushPosts();
    proof.expect(
      "nothing was posted to Linear",
      (await proof.rowsForLinear()).length === 0,
      await proof.rowsForLinear(),
    );
  },
} satisfies Proof;
