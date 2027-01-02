import { expect, test } from "bun:test";
import {
  applyWorkItemEvent,
  beginIssueSourceConnectSteps,
  completeIssueSourceConnectSteps,
  ensureIssueSourceInstallSteps,
  getWorkItem,
  insertQueuedItem,
  linkIdentitySteps,
  setIssueSourceValueSteps,
  type Db,
} from "../src/db";
import { describePglite, seed } from "./pglite-fixtures";
import { publicRepository } from "./real/github";
import { linearAccount } from "./real/linear";
import { connectedTo } from "./real/linear-command";
import { linearRun } from "./real/linear-run";
import { runSteps } from "./real/steps";
import { workspaceWithRunners } from "./runner-slot-fixture";

const KEY = { PAWS_REAL_LINEAR_KEY: "lin_api_test", PAWS_REAL_LINEAR_TEAM: "TEST" };

/* Why: Linear answers each request by the name of its operation. */
function linear(answers: Record<string, object>) {
  const asked: { name: string; variables: object; key: string | null }[] = [];
  const account = linearAccount(KEY, async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    const name = /(?:query|mutation) (\w+)/.exec(query)![1]!;
    asked.push({ name, variables, key: new Headers(init?.headers).get("authorization") });
    return Response.json(answers[name] ?? { errors: [{ message: "Unknown" }] });
  });
  return { account, asked };
}

test("the test workspace is the one that the key belongs to", async () => {
  const viewer = { id: "person", organization: { id: "org" } };
  const found = linear({ RealWorkspace: { data: { viewer, teams: { nodes: [{ id: "team" }] } } } });
  expect(await found.account.workspace()).toEqual({
    ...{ userId: "person", organizationId: "org", teamId: "team" },
  });
  expect(found.asked).toEqual([
    { name: "RealWorkspace", variables: { team: "TEST" }, key: KEY.PAWS_REAL_LINEAR_KEY },
  ]);
  const without = linear({ RealWorkspace: { data: { viewer, teams: { nodes: [] } } } });
  await expect(without.account.workspace()).rejects.toThrow("has no team TEST");
});

test("only the sessions of the run's own issue count", async () => {
  const session = (status: string, id: string | null) => ({ status, issue: id ? { id } : null });
  const nodes = [session("complete", "mine"), session("active", "other"), session("error", null)];
  const { account } = linear({
    RealIssueState: { data: { issue: { state: { type: "completed" } } } },
    RealSessions: { data: { agentSessions: { nodes } } },
  });
  expect(await account.result("mine")).toEqual({ state: "completed", sessions: ["complete"] });
});

test("a refusal by Linear or GitHub is an error, never an empty answer", async () => {
  await expect(linear({}).account.remove("issue")).rejects.toThrow("Linear refused a request");
  const github = publicRepository("acme/app", async () => new Response(null, { status: 403 }));
  await expect(github.file("runs/1.txt")).rejects.toThrow("GitHub answered 403");
});

describePglite((open) => {
  async function withStore(work: (db: Db) => Promise<void>) {
    const { db, close } = await open();
    try {
      await work(db);
    } finally {
      await close();
    }
  }

  test("a run needs Paws in the test workspace, with the test repository alone", () =>
    withStore(async (db) => {
      const { userId, workspace } = await workspaceWithRunners(db, "acme/app");
      const person = { userId: "person", organizationId: "org" };
      const connected = (repository = "acme/app", member = person) =>
        connectedTo(db, workspace.id, repository, member);
      await expect(connected()).rejects.toThrow("isn't connected to Linear yet");
      const now = Date.now();
      const installId = await db.transaction(function* (q) {
        const input = { workspaceId: workspace.id, source: "linear", now };
        const { id } = yield* ensureIssueSourceInstallSteps(q, input);
        const stateHash = "state";
        const until = { stateHash, expiresAt: now + 60_000, userId, now };
        yield* beginIssueSourceConnectSteps(q, id, until);
        const account = { id: "org", name: "Test" };
        yield* completeIssueSourceConnectSteps(q, id, { stateHash, account, now });
        const installation = { organizationId: "org", appUserId: "paws" };
        yield* setIssueSourceValueSteps(q, id, "value", "installation", installation, now);
        return id;
      });
      await expect(connected()).rejects.toThrow("hasn't linked their account");
      await db.transaction((q) =>
        linkIdentitySteps(q, {
          ...{ installId, workspaceId: workspace.id, externalId: "person", userId },
          ...{ linkedBy: "connect", now },
        }),
      );
      expect(await connected()).toBe("paws");
      await expect(connected("acme/app", { ...person, organizationId: "work" })).rejects.toThrow(
        "another Linear workspace",
      );
      await expect(connected("acme/other")).rejects.toThrow("It works in acme/app");
    }));

  // Why: `during` is what happens to the work while the run waits for its merge.
  async function stoppedRun(db: Db, during: () => Promise<unknown>) {
    const removed: string[] = [];
    const steps = runSteps(() => {});
    let waits = 0;
    const run = linearRun({
      ...{ store: db, runId: "run1", steps, say: () => {} },
      linear: {
        async start() {
          await insertQueuedItem(db, { id: "TEST-1", now: Date.now() });
          await seed(db, (q) =>
            q.orm.update(q.t.workItem).set({
              ...{ issueProvider: "linear", issueExternalId: "issue", issueKey: "TEST-1" },
              ...{ issueUrl: "https://linear.app/test/issue/TEST-1", issueInstance: "linear" },
            }),
          );
          return "issue";
        },
        result: async () => ({ state: "started", sessions: [] }),
        remove: async (id) => void removed.push(id),
      },
      github: publicRepository("acme/app", async () => new Response(null, { status: 404 })),
      account: {
        title: "Boat",
        vmName: (id) => id,
        vm: async () => null,
        vms: async () => [],
        remove: async () => {},
      },
      network: { remove: async () => {} },
      async wait() {
        if (++waits > 3) throw new Error("You stopped the run.");
        await during();
      },
    });
    await expect(run).rejects.toThrow();
    return { removed, last: steps.steps.at(-1), item: await getWorkItem(db, "TEST-1") };
  }

  test("a stopped run cancels its work and deletes its issue", () =>
    withStore(async (db) => {
      const { removed, last, item } = await stoppedRun(db, async () => {});
      expect(last).toMatchObject({ name: "Paws merged the work", problem: "You stopped the run." });
      expect(item?.state).toBe("cancelled");
      expect(removed).toEqual(["issue"]);
    }));

  test("a question ends the run at once, because nobody is there to answer", () =>
    withStore(async (db) => {
      const { removed, last } = await stoppedRun(db, () =>
        seed(db, (q) =>
          q.orm.insert(q.t.question).values({
            ...{ id: "ask", itemId: "TEST-1", sessionId: "session", body: "Which colour?" },
            ...{ status: "open", createdAt: Date.now() },
          }),
        ),
      );
      expect(last?.problem).toBe("Paws asks: Which colour?");
      expect(removed).toEqual(["issue"]);
    }));

  test("work that ends without a merge fails the run and still deletes the issue", () =>
    withStore(async (db) => {
      const { removed, last } = await stoppedRun(db, () =>
        applyWorkItemEvent(db, "TEST-1", "cancel"),
      );
      expect(last?.problem).toBe("The work ended as cancelled.");
      expect(removed).toEqual(["issue"]);
    }));
});
