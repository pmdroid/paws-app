import { expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { tempStore } from "../../test/pglite";
import { enqueueWorkspaceWebhookSteps, listOutbox } from "../db";
import { manageWorkspaceWebhooks } from "./admin";
import { workspaceWebhookDeliverer } from "./delivery";

test("admin challenge enables only scoped, minimal delivery and rotation fences existing jobs", async () => {
  const { db, close } = await tempStore();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-webhooks-"));
  const workspaceId = randomUUID();
  const otherWorkspaceId = randomUUID();
  const project = "11111111-1111-4111-8111-111111111111";
  const issue = "22222222-2222-4222-8222-222222222222";
  const head = "a".repeat(40);
  try {
    await db.transaction(function* (q) {
      const { workspace, linearProjectTeam, linearSession, workItem, question } = q.t;
      yield* q.exec(
        q.orm
          .insert(workspace)
          .values({ id: workspaceId, linearOrganizationId: "o1", name: "w1", createdAt: 0 }),
      );
      yield* q.exec(
        q.orm
          .insert(linearProjectTeam)
          .values({ workspaceId, projectId: project, teamId: "t1", seenAt: 1 }),
      );
      yield* q.exec(
        q.orm.insert(linearSession).values({
          sessionId: "s1",
          issueId: issue,
          organizationId: "o1",
          teamId: "t1",
          createdAt: 1,
        }),
      );
      yield* q.exec(
        q.orm.insert(workItem).values({
          id: "i1",
          delegationId: "d1",
          sessionKey: "s1",
          title: "Private title",
          linearIdentifier: "EX-1",
          linearIssueId: issue,
          linearProjectId: project,
          linearProjectName: "Example",
          state: "merge_queue",
          branchName: "paws/ex-1",
          position: 0,
          createdAt: 1,
          acceptedHead: head,
        }),
      );
      yield* q.exec(
        q.orm.insert(question).values({
          id: "q1",
          itemId: "i1",
          sessionId: "s1",
          body: "Private question",
          status: "open",
          createdAt: 1,
        }),
      );
    });
    let secret: string;
    let receiveChallenge = false;
    const received: { body: string; headers: Headers }[] = [];
    const transport = {
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      post: (async (_url: string | URL, init?: RequestInit) => {
        const body = String(init?.body);
        const headers = new Headers(init?.headers);
        expect(headers.get("paws-webhook-signature")).toBe(
          "v1=" +
            createHmac("sha256", secret)
              .update(
                `${headers.get("paws-webhook-timestamp")}.${headers.get("paws-webhook-id")}.${body}`,
              )
              .digest("hex"),
        );
        received.push({ body, headers });
        const challenge = headers.get("paws-webhook-challenge");
        return new Response(null, {
          status: 204,
          ...(challenge && receiveChallenge
            ? { headers: { "paws-webhook-challenge": challenge } }
            : {}),
        });
      }) as typeof fetch,
    };
    const principal = {
      workspaceId,
      role: "admin" as const,
      userId: "u1",
      authenticatedAt: 0,
      teamIds: [],
    };
    const call = (method: string, path = "", body?: unknown, as = principal) =>
      manageWorkspaceWebhooks(
        new Request(`https://paws.example/api/settings/webhooks${path}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
        { store: db, principal: as, secretsDir, transport },
      );
    const input = {
      url: "https://hook.example.com/paws",
      projectId: project,
      events: ["question.opened", "pull_request.ready"],
    };
    expect(
      (await call("POST", "", input, { ...principal, workspaceId: otherWorkspaceId })).status,
    ).toBe(400);
    const created = await call("POST", "", input);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const result = (await created.json()) as { secret: string; subscription: { id: string } };
    secret = result.secret;
    const id = String(result.subscription.id);
    const path = "/" + id;
    expect((await call("POST", path + "/enable")).status).toBe(422);
    expect((await call("POST", path + "/test")).status).toBe(422);
    receiveChallenge = true;
    expect((await call("POST", path + "/test")).status).toBe(200);
    const testEvent = received.at(-1)!;
    expect(testEvent.headers.get("paws-webhook-subscription")).toBe(id);
    expect(JSON.parse(testEvent.body)).toEqual({
      version: 1,
      id: testEvent.headers.get("paws-webhook-id"),
      type: "webhook.test",
    });
    expect((await call("POST", path + "/enable")).status).toBe(200);
    const listed = await (await call("GET")).text();
    expect(listed).not.toContain(secret);
    expect(listed).not.toContain("encryptedSecret");
    expect(
      (await call("GET", path, undefined, { ...principal, workspaceId: otherWorkspaceId })).status,
    ).toBe(404);
    const queue = () =>
      db.transaction(function* (q) {
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "question.opened",
          itemId: "i1",
          questionId: "q1",
          now: 2,
        });
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: "i1",
          url: "https://github.com/example/demo/pull/2",
          pullNumber: 2,
          head,
          now: 3,
        });
        yield* enqueueWorkspaceWebhookSteps(q, {
          type: "pull_request.ready",
          itemId: "i1",
          url: "https://github.com/example/demo/pull/2",
          pullNumber: 2,
          head: "b".repeat(40),
          now: 3,
        });
      });
    await queue();
    await queue();
    const rows = await listOutbox(db);
    expect(rows).toHaveLength(2);
    const deliver = workspaceWebhookDeliverer({ store: db, secretsDir, transport });
    const context = { signal: new AbortController().signal, isCurrent: async () => true };
    for (const row of rows) await deliver(row, context);
    expect(received.map((entry) => entry.body).join()).not.toContain("Private");
    expect(JSON.parse(received.at(-2)!.body)).toMatchObject({
      type: "question.opened",
      project_id: project,
      data: { issue_id: issue, issue_key: "EX-1", question_id: "q1" },
    });
    expect(JSON.parse(received.at(-1)!.body)).toMatchObject({
      type: "pull_request.ready",
      data: { head, pull_number: 2, url: "https://github.com/example/demo/pull/2" },
    });
    await db.run((q) =>
      q.exec(q.orm.update(q.t.question).set({ cancelledAt: 5 }).where(eq(q.t.question.id, "q1"))),
    );
    await expect(deliver(rows[0]!, context)).rejects.toThrow("no longer current");
    expect((await call("POST", path + "/rotate")).status).toBe(200);
    await expect(deliver(rows[1]!, context)).rejects.toThrow("no longer current");
    expect(received).toHaveLength(4);
  } finally {
    await close();
    rmSync(secretsDir, { recursive: true, force: true });
  }
});
