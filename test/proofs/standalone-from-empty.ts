import { runner } from "./candidate-ci-shards";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createAccountManagement } from "../../src/account-management";
import { runAgent } from "../../src/acp";
import * as data from "../../src/db";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  issueVmPlacementSteps,
} from "../../src/issue-vm";
import { findOpenQuestion } from "../../src/questions";
import { itemOwnerScopeSteps } from "../../src/runner-placement";
import { handleWorkRequest, WORK_API_PATH } from "../../src/work-start";
import { workspaceId as newId } from "../../src/workspace";
import { cloneRunnerPg } from "../e2e-harness";
import { githubSignIn, ORIGIN } from "../github-sign-in";
import { runnerCheckout } from "../helpers";
import { currentRunnerHost, reportFixtureBindings } from "../pglite-fixtures";
import { connectRepository } from "./fixtures/standalone-workspace";
import { widgetAgent } from "./fixtures/widget-agent";
import type { Proof } from "./harness";
import merged from "./native-work-merged";

const repository = "acme/widgets";
const driver = createFakeIssueVmDriver();
let asked = false;
export default {
  covers: [
    "src/{workspace,work-start,issue-vm,account-management}/**",
    "test/github-sign-in.ts",
    "test/proofs/harness.ts",
  ],
  summary:
    "From an empty GitHub workspace, answer a question after restart and merge on an issue VM.",
  env: { PAWS_SIGN_IN: "github" },
  forbidLinear: true,
  startupGates: merged.startupGates,
  runnerSetup: () => ({
    eligibleRunner: async () => null,
    issueVm: function* (q, itemId, now, options) {
      const scope = yield* itemOwnerScopeSteps(q, itemId);
      assert(scope);
      return yield* issueVmPlacementSteps(q, {
        workspaceId: scope.workspaceId,
        memberUserId: scope.ownerUserId,
        itemId,
        now,
        providers: ["exe-dev"],
        create: options?.create,
      });
    },
  }),
  remoteExecution: (db) => ({
    agentForSession: () => runAgent,
    agentForItem: (itemId) =>
      cloneRunnerPg(
        { owner: "acme", repo: "widgets" },
        async (input) => {
          const vm = await db.run((q) => data.latestItemIssueVmSteps(q, itemId));
          assert(
            vm?.runnerId && vm.state === "awake" && driver.vms.get(vm.id) === "on",
            "Expected a live issue VM",
          );
          return runner(input);
        },
        db,
      ),
  }),
  agent(input) {
    if (!asked && input.purpose === "implement") {
      asked = true;
      return [{ type: "ask_team", question: "Include archived widgets?" }];
    }
    return widgetAgent({
      ...input,
      worktree: runnerCheckout(process.env.PAWS_HOME!, input.itemId),
    });
  },
  async run(proof) {
    const db = proof.store,
      root = process.env.PAWS_HOME!;
    assert.equal(await data.standaloneWorkspace(db), null);
    const { principal, member } = await githubSignIn(db, root);
    const { workspaceId, userId } = principal;
    proof.expect(
      "the invitation joins the same workspace",
      member.workspaceId === workspaceId && member.role === "member",
    );
    await connectRepository(proof, workspaceId);
    const api = createAccountManagement({
      store: db,
      secretsDir: join(root, "secrets"),
      checkApiKey: async () => true,
      checkClaudeToken: async () => true,
    });
    for (const [agent, action, body] of [
      ["codex", "api-key", { key: "fake-codex-key" }],
      ["claude", "token", { token: "sk-ant-oat01-good" }],
    ] as const) {
      const account = await data.createAgentAccount(db, {
        workspaceId,
        ownerUserId: userId,
        agent,
        label: agent,
        now: Date.now(),
      });
      const saved = await api(
        new Request(ORIGIN + "/api/runners/agent-accounts/" + account.id + "/" + action, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        principal,
      );
      assert(saved?.ok, (await saved?.text()) ?? "Route missing");
    }
    const now = Date.now();
    await db.run((q) =>
      data.insertIssueVmGrantSteps(q, {
        workspaceId,
        memberUserId: userId,
        grantedBy: userId,
        limit: 1,
        endsAt: now + 600000,
        now,
      }),
    );
    const runnerId = newId(now);
    const sweep = createIssueVmSweep(db, {
      drivers: {
        "exe-dev": {
          ...driver,
          async create(id, call) {
            await driver.create(id, call);
            const enrollment = { name: "paws-iv-" + id.toLowerCase(), tokenHash: "fixture", now };
            await db.transaction(function* (q) {
              yield* data.createRunnerEnrollmentSteps(q, {
                ...enrollment,
                id: newId(now),
                workspaceId,
                userId,
                expiresAt: now + 600000,
                issueVmId: id,
              });
              yield* data.enrollRunnerSteps(q, {
                ...enrollment,
                runnerId,
                certificate: {
                  fingerprint: "fake",
                  serial: "1",
                  pem: "pem",
                  notBefore: now,
                  notAfter: now + 600000,
                },
              });
              yield* data.noteRunnerSeenSteps(q, runnerId, now);
              yield* q.exec(currentRunnerHost(q, runnerId, now));
              yield* data.recordRunnerRepositoriesSteps(q, runnerId, [repository], now);
            });
            await reportFixtureBindings(db, workspaceId, runnerId, now);
            const bindings = await data.listAgentBindings(db, workspaceId);
            proof.expect(
              "the VM binds both stored accounts",
              bindings.filter((b) => b.runnerId === runnerId).length === 2,
            );
          },
        },
      },
      now: Date.now,
    });
    const form = {
      clientToken: "standalone",
      title: "Count widgets",
      brief: "Write the shelf count to widgets.txt.",
      acceptanceCriteria: "",
      repository,
      mode: "code",
    };
    const started = await handleWorkRequest(
      new Request(ORIGIN + WORK_API_PATH, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      }),
      { store: db, principal },
    );
    assert(started?.ok, (await started?.text()) ?? "Route missing");
    const [item] = await data.listWorkItems(db);
    assert(item);
    await proof.dispatch();
    await sweep();
    await sweep();
    await proof.dispatch();
    const question = () => findOpenQuestion(proof.store, item.sessionId);
    assert(await proof.waitFor("the agent asks in Paws", async () => !!(await question()), 15000));
    await proof.restart();
    const open = await question();
    assert(open);
    assert.equal(
      await proof.answerQuestionInPaws({
        questionId: open.id,
        answer: "No",
        answeredBy: "paws:" + userId,
        answeredByName: "first-admin",
      }),
      "answered",
    );
    const current = () => data.getWorkItem(proof.store, item.id);
    assert(
      await proof.waitFor(
        "the answer leads to a merge",
        async () => (await current())?.state === "merged",
        60000,
      ),
    );
    const visible = await proof.store.run((q) =>
      data.workspaceSessionIdsSteps(q, workspaceId, member.userId, ""),
    );
    proof.expect(
      "the second member sees the merged item",
      data.itemVisibleWith((await current())!, visible),
    );
    const results = (viewer: string) =>
      proof.store.run((q) =>
        data.recentResultsSteps(
          q,
          { workspaceId, userId: viewer, sessionIds: [] },
          Date.now(),
          item.id,
        ),
      );
    proof.expect(
      "only the requester sees the finished result",
      (await results(userId)).length === 1 && (await results(member.userId)).length === 0,
    );
  },
} satisfies Proof;
