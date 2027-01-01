import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { and, eq, like } from "drizzle-orm";
import {
  bindWorkItemRepository,
  createMcpGrantSteps,
  getWorkItem,
  replaceWorkspaceRepositories,
  upsertMcpClientSteps,
  type Db,
} from "../src/db";
import {
  RUNTIME_READ_SCOPE,
  WORK_CONTROL_SCOPE,
  type RuntimeReadScope,
  type WorkControlAction,
} from "../src/outside-requests";
import { createMcpWorkControl, handleMcpWritesRequest } from "../src/mcp-writes";
import type { WorkspacePrincipal } from "../src/workspace";
import { seed } from "./pglite-fixtures";
import { createExecutionControlsFixturePg } from "./local/execution-controls";
import { MCP_ADDRESS } from "./signed-in-plugins";

const ALLOWED = "fixture/allowed";
const OTHER = "fixture/other";

async function world(options: { queue?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "paws-mcp-control-"));
  const fixture = await createExecutionControlsFixturePg(root, options);
  const { db } = fixture;
  const now = Date.now();
  await replaceWorkspaceRepositories(db, {
    workspaceId: "workspace",
    actorId: "admin",
    repositories: [
      { repository: ALLOWED, teamId: "team" },
      { repository: OTHER, teamId: "team" },
    ],
    now,
  });
  await bindWorkItemRepository(db, "controlled", {
    owner: "fixture",
    repo: "allowed",
    remoteUrl: "https://github.com/fixture/allowed.git",
  });
  await seed(db, (q) =>
    q.orm.insert(q.t.workStart).values({
      itemId: "controlled",
      workspaceId: "workspace",
      idempotencyKey: "start-controlled",
      mode: "code",
      repository: ALLOWED,
      proposedBy: "member",
      proposedAt: now,
      startedBy: "member",
      startedAt: now,
    }),
  );
  const grant = async (
    id: string,
    userId: string,
    scopes: string[],
    repositories: string[] | null = null,
  ): Promise<RuntimeReadScope> => {
    await db.run(function* (q) {
      yield* upsertMcpClientSteps(q, {
        workspaceId: "workspace",
        clientId: "https://client.example/meta",
        kind: "cimd",
        name: "Client",
        redirectUris: ["https://client.example/cb"],
        createdAt: now,
        metadataFetchedAt: now,
      });
      yield* createMcpGrantSteps(q, {
        address: MCP_ADDRESS,
        id,
        workspaceId: "workspace",
        userId,
        clientId: "https://client.example/meta",
        label: id,
        scopes,
        repositories,
        expiresAt: now + 3_600_000,
        now,
      });
    });
    return {
      workspaceId: "workspace",
      userId,
      grantId: id,
      clientId: "https://client.example/meta",
      repositories: repositories ?? [ALLOWED, OTHER],
      sessions: null,
      scopes,
    };
  };
  const control = createMcpWorkControl({
    store: db,
    controls: () => fixture.controls,
    linearClientId: () => "client",
  });
  const owner = await grant("grant-owner", "member", [RUNTIME_READ_SCOPE, WORK_CONTROL_SCOPE]);
  const version = async () => (await getWorkItem(db, "controlled"))!.version;
  const state = async () => (await getWorkItem(db, "controlled"))!.state;
  let keys = 0;
  const ask = async (
    action: WorkControlAction,
    choice: { scope?: RuntimeReadScope; key?: string; version?: number; workId?: string } = {},
  ) =>
    control.request(choice.scope ?? owner, {
      action,
      workId: choice.workId ?? "controlled",
      expectedVersion: choice.version ?? (await version()),
      idempotencyKey: choice.key ?? `key-${++keys}-${action}`,
    });
  const member = { workspaceId: "workspace", userId: "member" };
  return {
    db,
    control,
    owner,
    grant,
    ask,
    version,
    state,
    member,
    async close() {
      await fixture.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function audits(db: Db, pattern: string) {
  return db.run((q) =>
    q.all(
      q.orm
        .select({ action: q.t.workspaceAccessAudit.action })
        .from(q.t.workspaceAccessAudit)
        .where(
          and(
            eq(q.t.workspaceAccessAudit.workspaceId, "workspace"),
            like(q.t.workspaceAccessAudit.action, pattern),
          ),
        )
        .orderBy(q.t.workspaceAccessAudit.id),
    ),
  );
}

test("the owner's connection pauses and resumes work only after a person approves, one receipt each", async () => {
  const w = await world();
  try {
    assert.equal(await w.state(), "running");
    const resumeRunning = await w.ask("resume");
    assert.equal(resumeRunning.status, "refused");
    assert.equal(resumeRunning.reason, "not_available");

    const pause = await w.ask("pause", { key: "pause-once" });
    assert.equal(pause.status, "requested");
    assert.equal(pause.target?.repository, ALLOWED);
    assert.equal(await w.state(), "running");

    const approved = await w.control.decide(w.member, pause.receiptId, "approve");
    assert.equal(approved.kind, "decided");
    assert.equal(approved.kind === "decided" && approved.request.status, "applied");
    assert.equal(await w.state(), "paused");

    const again = await w.ask("pause", { key: "pause-once" });
    assert.equal(again.receiptId, pause.receiptId);
    assert.equal(again.status, "applied");
    assert.equal(
      (await w.control.decide(w.member, pause.receiptId, "approve")).kind,
      "already_decided",
    );
    assert.equal((await audits(w.db, "execution.pause")).length, 1);

    const resume = await w.ask("resume");
    assert.equal(resume.status, "requested");
    assert.equal(await w.state(), "paused");
    const resumed = await w.control.decide(w.member, resume.receiptId, "approve");
    assert.equal(resumed.kind === "decided" && resumed.request.status, "applied");
    assert.notEqual(await w.state(), "paused");
    assert.equal((await audits(w.db, "execution.resume")).length, 1);
    assert.equal((await w.control.requests(w.member)).length, 3);
  } finally {
    await w.close();
  }
});

test("without approval nothing changes, and only the grant's member can approve or refuse", async () => {
  const w = await world();
  try {
    const pause = await w.ask("pause");
    assert.equal(
      (
        await w.control.decide(
          { workspaceId: "workspace", userId: "admin" },
          pause.receiptId,
          "approve",
        )
      ).kind,
      "not_found",
    );
    assert.equal(await w.state(), "running");
    const refused = await w.control.decide(w.member, pause.receiptId, "refuse");
    assert.equal(refused.kind === "decided" && refused.request.status, "refused");
    assert.equal(refused.kind === "decided" && refused.request.reason, "refused");
    assert.equal(await w.state(), "running");
    assert.equal((await audits(w.db, "execution.%")).length, 0);
  } finally {
    await w.close();
  }
});

test("stop asks for approval, then ends the work", async () => {
  const w = await world();
  try {
    const stop = await w.ask("stop");
    assert.equal(stop.status, "requested");
    assert(stop.effects.some((line) => line.includes("pull request")));
    assert.equal(await w.state(), "running");
    const stopped = await w.control.decide(w.member, stop.receiptId, "approve");
    assert.equal(stopped.kind === "decided" && stopped.request.status, "applied");
    assert.equal(await w.state(), "cancelled");
  } finally {
    await w.close();
  }
});

test("a stale expected_version is a version conflict on each tool, and a change before approval expires it", async () => {
  const w = await world();
  try {
    const stale = (await w.version()) - 1;
    for (const action of ["pause", "stop", "resume"] as const) {
      const receipt = await w.ask(action, { version: stale });
      assert.equal(receipt.status, "refused");
      assert.equal(receipt.reason, "version_conflict");
    }
    assert.equal(await w.state(), "running");

    const pause = await w.ask("pause");
    await seed(w.db, (q) =>
      q.orm
        .update(q.t.workItem)
        .set({ version: pause.target!.version + 1 })
        .where(eq(q.t.workItem.id, "controlled")),
    );
    const expired = await w.control.decide(w.member, pause.receiptId, "approve");
    assert.equal(expired.kind === "decided" && expired.request.status, "refused");
    assert.equal(expired.kind === "decided" && expired.request.reason, "expired");
    assert.equal(await w.state(), "running");
  } finally {
    await w.close();
  }
});

test("reach is the member's own work in the connection's repositories, with no admin bypass", async () => {
  const w = await world();
  try {
    const admin = await w.grant("grant-admin", "admin", [RUNTIME_READ_SCOPE, WORK_CONTROL_SCOPE]);
    const narrow = await w.grant(
      "grant-narrow",
      "member",
      [RUNTIME_READ_SCOPE, WORK_CONTROL_SCOPE],
      [OTHER],
    );
    const readOnly = await w.grant("grant-read", "member", [RUNTIME_READ_SCOPE]);
    for (const scope of [admin, narrow, readOnly]) {
      const receipt = await w.ask("pause", { scope });
      assert.equal(receipt.reason, "not_found");
      assert.equal(receipt.target, null);
    }
    assert.equal((await w.ask("pause", { workId: "missing" })).reason, "not_found");
    assert.equal(await w.state(), "running");
  } finally {
    await w.close();
  }
});

test("a pre-approval applies to its own action and repository only", async () => {
  const w = await world();
  try {
    assert.equal(await w.control.addPreApproval(w.member, "pause", "fixture/hidden"), null);
    assert(await w.control.addPreApproval(w.member, "pause", OTHER));
    assert(await w.control.addPreApproval(w.member, "stop", ALLOWED));
    assert.equal((await w.ask("pause")).status, "requested");
    assert.equal(await w.state(), "running");

    await w.control.addPreApproval(w.member, "pause", ALLOWED);
    const pause = await w.ask("pause");
    assert.equal(pause.status, "applied");
    assert.equal(pause.preApproved, true);
    assert.equal(await w.state(), "paused");
    assert.equal(await w.control.removePreApproval(w.member, "pause", ALLOWED), true);
    assert.deepEqual(
      (await w.control.preApprovals(w.member)).map((row) => `${row.action} ${row.repository}`),
      [`stop ${ALLOWED}`, `pause ${OTHER}`],
    );
  } finally {
    await w.close();
  }
});

test("an approved control in queue mode says queued", async () => {
  const w = await world({ queue: true });
  try {
    const pause = await w.ask("pause");
    const queued = await w.control.decide(w.member, pause.receiptId, "approve");
    assert.equal(queued.kind === "decided" && queued.request.status, "queued");
  } finally {
    await w.close();
  }
});

test("the dashboard API lists the member's requests and approves one", async () => {
  const w = await world();
  try {
    const principal = {
      workspaceId: "workspace",
      userId: "member",
      role: "member",
    } as WorkspacePrincipal;
    const call = (path: string, body?: unknown) =>
      handleMcpWritesRequest(
        new Request(`http://paws.test${path}`, {
          method: body === undefined ? "GET" : "POST",
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
        { control: w.control, principal },
      );
    const pause = await w.ask("pause");
    const list = (await (await call("/api/mcp-requests"))!.json()) as {
      requests: { receiptId: string }[];
    };
    assert.deepEqual(
      list.requests.map((entry) => entry.receiptId),
      [pause.receiptId],
    );
    assert.equal((await call("/api/mcp-requests/approve", { id: "nope" }))!.status, 404);
    const approved = await call("/api/mcp-requests/approve", { id: pause.receiptId });
    assert.equal(approved!.status, 200);
    assert.equal(
      ((await approved!.json()) as { request: { status: string } }).request.status,
      "applied",
    );
    assert.equal((await call("/api/mcp-requests/refuse", { id: pause.receiptId }))!.status, 409);
    assert.equal(
      (await call("/api/mcp-pre-approvals", { action: "pause", repository: "*/*" }))!.status,
      400,
    );
    assert.equal(
      (await call("/api/mcp-pre-approvals", { action: "pause", repository: ALLOWED }))!.status,
      200,
    );
    assert.equal(
      (await call("/api/mcp-pre-approvals/remove", { action: "pause", repository: ALLOWED }))!
        .status,
      200,
    );
    assert.equal((await call("/api/mcp-pre-approvals"))!.status, 200);
  } finally {
    await w.close();
  }
});
