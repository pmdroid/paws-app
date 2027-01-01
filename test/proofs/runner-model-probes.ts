import { eq } from "drizzle-orm";
import { FakeClock, setJournalSink } from "../../src/core";
import {
  commandAccount,
  insertIssueVmSteps,
  listAgentBindings,
  setIssueVmRunnerSteps,
} from "../../src/db";
import { createRunnerModels } from "../../src/runner-models";
import { RUNNER_MEMORY_ACCOUNT_PROTOCOL } from "../../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../../src/runner-work";
import {
  offerFixtureModels,
  seed,
  shareIssueVmRunners,
  signInFixtureRunner,
} from "../pglite-fixtures";
import { NOW, workspaceWithRunners } from "../runner-slot-fixture";
import type { Proof } from "./harness";

export default {
  covers: ["src/runner-models/**", "src/runner-work/control.ts", "src/db/agent-models.ts"],
  summary: "Waiting agents get priority, with one probe per runner and ten per tick.",
  agent: () => [],
  async run(proof) {
    const db = proof.store;
    const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
    const clock = new FakeClock(NOW);
    const now = () => clock.now();
    const work = createRunnerWork({
      store: db,
      now,
      eventKey: Buffer.alloc(32),
      onFirstHeartbeat: (runnerId) => models.refresh(runnerId),
    });
    const models = createRunnerModels({ store: db, work, now });
    const probes = () => db.run((q) => q.all(q.orm.select().from(q.t.agentModelProbe)));
    const a = await pair("waiting-for-claude");
    await signInFixtureRunner(db, a, "codex");
    await queue("model-wait");
    await seed(db, (q) =>
      q.orm.insert(q.t.job).values({
        queue: "run.start",
        runAt: NOW,
        createdAt: NOW,
        payload: {
          itemId: "model-wait",
          capacityWait: {
            since: NOW,
            attempt: 0,
            runnerIds: [],
            modelProbe: { agent: "claude", runnerIds: [a] },
          },
        },
      }),
    );
    const b = await pair("codex-due");
    await signInFixtureRunner(db, b, "codex");
    await offerFixtureModels(db, b, "claude", ["sonnet"], NOW);
    for (let i = 2; i < 5; i++) await pair(`batch-${i}`);
    await shareIssueVmRunners(db);
    await models.refresh();
    const first = await probes();
    proof.expect(
      "five runners receive one probe each and A gets Claude",
      first.length === 5 &&
        new Set(first.map((p) => p.runnerId)).size === 5 &&
        first.some((p) => p.runnerId === a && p.agent === "claude") &&
        first.some((p) => p.runnerId === b && p.agent === "codex"),
      first.map((p) => [p.runnerId, p.agent]),
    );
    for (let i = 0; i < 15; i++) await pair(`cap-${i}`);
    await shareIssueVmRunners(db);
    await models.refresh();
    proof.expect("the next tick adds exactly ten probes", (await probes()).length === 15);

    const vm = await pair("issue-vm");
    await signInFixtureRunner(db, vm, "codex");
    await queue("vm-item");
    const spec = {
      vcpus: 4,
      memoryGb: 8,
      diskGb: null,
      packages: [],
      probeProfiles: ["claude", "codex"].map((agent) => ({ agent, model: null })),
    };
    await db.transaction(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId: "vm-item",
        provider: "host",
        spec,
        now: NOW,
      });
      yield* setIssueVmRunnerSteps(q, { id, runnerId: vm });
      yield* q.exec(
        q.orm
          .update(q.t.runner)
          .set({ lastSeenAt: null, isolation: "issue_vm" })
          .where(eq(q.t.runner.id, vm)),
      );
    });
    const binding = (await listAgentBindings(db, workspace.id)).find(
      (row) => row.runnerId === vm && row.agent === "claude",
    )!;
    const http = createRunnerWorkHttp(work);
    const heartbeat = () =>
      http(
        new Request("http://runner.test/v1/heartbeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            accounts: { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings: [] },
          }),
        }),
        vm,
      );
    await heartbeat();
    const [probe] = (await probes()).filter((p) => p.runnerId === vm);
    proof.expect(
      "first heartbeat enqueues Claude using the VM's central account",
      probe?.agent === "claude" &&
        (await commandAccount(db, probe.commandId))?.bindingId === binding.id,
    );
    await Promise.all([models.refresh(), models.refresh(vm)]);
    proof.expect(
      "enrollment and scheduled refresh leave one outstanding probe",
      (await probes()).filter((p) => p.runnerId === vm).length === 1,
    );

    const lines: string[] = [];
    const restore = setJournalSink((line) => lines.push(line));
    try {
      clock.advance(10 * 60_000);
      await seed(db, (q) =>
        q.orm.delete(q.t.secret).where(eq(q.t.secret.name, `agent-account-${binding.accountId}`)),
      );
      await heartbeat();
      await models.refresh();
      clock.advance(121_000);
      await heartbeat();
      await models.refresh();
    } finally {
      restore();
    }
    proof.expect(
      "a refused Claude account logs once and Codex still probes",
      lines.filter((line) => line.includes(`model probe skipped runner=${vm} agent=claude reason=`))
        .length === 1 && (await probes()).some((p) => p.runnerId === vm && p.agent === "codex"),
      lines,
    );
  },
} satisfies Proof;
