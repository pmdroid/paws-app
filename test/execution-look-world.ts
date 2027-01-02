import { eq } from "drizzle-orm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeClock } from "../src/core";
import { API_KEY_FILE, writeAgentCredentialSteps } from "../src/credentials";
import {
  addProviderKeyAccountSteps,
  cancelExecutionSteps,
  claimNextJobSteps,
  createRunnerEnrollmentSteps,
  enrollRunnerSteps,
  EXECUTION_QUEUE,
  executionSteps,
  listAgentBindingsSteps,
  noteRunnerSeenSteps,
  recordRunnerAccountCapabilitySteps,
  recordRunnerHostStatusSteps,
  startExecutionSteps,
  type Db,
  type Execution,
  type IssueVm,
  type NewExecution,
} from "../src/db";
import {
  lookKind,
  workOnExecution,
  type ExecutionKind,
  type ExecutionKinds,
} from "../src/executions";
import {
  createFakeIssueVmDriver,
  createIssueVmSweep,
  lookOnIssueVmSteps,
  type IssueVmLook,
} from "../src/issue-vm";
import { createRunnerHelpers } from "../src/runner-helpers";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerModels } from "../src/runner-models";
import {
  RUNNER_MEMORY_ACCOUNT_PROTOCOL,
  type RunnerCommand,
  type RunnerHelperResult,
} from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { workspaceId, workspaceTokenHash } from "../src/workspace";
import { serverPostgres, tempStore } from "./pglite";
import { ownAgents } from "./plugin-sources";
import { NOW, REPOSITORY, workspaceWithRunners } from "./runner-slot-fixture";

export const COMMIT = "a".repeat(40);
export const LOOK_RUNNER = "0.1.157";
export const PROVIDER = "exe-dev";
export const KEY = "workspace-key-of-the-provider";
const LEASE = 30_000;

/* Why: Several connections only exist on a real server. PGlite takes the two control planes one after the other. */
async function openStore(connections: number) {
  const base = process.env.PAWS_TEST_DATABASE_URL;
  if (!base) return tempStore();
  const server = await serverPostgres(base, connections);
  return { db: server.store, close: server.close };
}

/* Invariant: The database, the queue, the VM lifecycle, the runner's helpers and the placement are the real ones. Only the provider and the machine are pretended. */
export async function lookWorld({
  key = true,
  provider = "anthropic",
  model = "opus",
  runner = LOOK_RUNNER as string | null,
  boots = true,
} = {}) {
  const { db, close } = await openStore(4);
  const { workspace, userId, queue } = await workspaceWithRunners(db);
  const clock = new FakeClock(NOW);
  const now = () => clock.now();
  const secretsDir = mkdtempSync(join(tmpdir(), "paws-look-"));
  const keyAccount = key && (await workspaceKey(db, secretsDir, workspace.id, provider));

  const work = createRunnerWork({
    ...{ store: db, now, eventKey: Buffer.alloc(32), secretsDir, agents: ownAgents() },
  });
  const models = createRunnerModels({ store: db, work, now });
  const health = createRunnerHealth({
    ...{ store: db, work, now },
    onResult: (id) => models.refresh(id),
  });
  /* Why: Paws asks each new runner which models its agent offers, and sends no work before the answer. */
  const probed = new Set<string>();
  const answerProbe = async (runnerId: string) => {
    if (probed.has(runnerId)) return;
    await models.refresh(runnerId);
    const [row] = await db.run((q) =>
      q.all(q.orm.select().from(q.t.runnerCommand).where(eq(q.t.runnerCommand.runnerId, runnerId))),
    );
    if (!row) return;
    probed.add(runnerId);
    const { payload } = row.envelope as { payload: Extract<RunnerCommand, { type: "probe" }> };
    await health.submit(runnerId, {
      ...{ executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", commandId: payload.id, role: "implementer" },
      ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
      ...{ agentExited: true, account: payload.account },
      identity: { session: "s", model: "opus", provider: "claude" },
      models: [{ id: "opus", name: "opus" }],
    });
  };

  const vms = () =>
    db.run((q) => q.all(q.orm.select().from(q.t.issueVm).orderBy(q.t.issueVm.id))) as Promise<
      IssueVm[]
    >;

  const vmProvider = createFakeIssueVmDriver();
  const runners = new Map<string, string>();
  const seen = async () => {
    for (const id of runners.values())
      await db.transaction((q) => noteRunnerSeenSteps(q, id, now()));
  };
  /* Why: What a new machine does when it starts: it joins, and says what it can do. */
  const boot = async (vmId: string) => {
    const token = `token-${vmId}`;
    const name = `paws-vm-${vmId.toLowerCase()}`;
    const runnerId = workspaceId(now());
    const { memberUserId } = (await vms()).find(({ id }) => id === vmId)!;
    await db.transaction((q) =>
      createRunnerEnrollmentSteps(q, {
        ...{ id: workspaceId(now()), tokenHash: workspaceTokenHash(token) },
        ...{ workspaceId: workspace.id, userId: memberUserId, name, issueVmId: vmId },
        ...{ expiresAt: now() + 600_000, now: now() },
      }),
    );
    await db.transaction((q) =>
      enrollRunnerSteps(q, {
        ...{ tokenHash: workspaceTokenHash(token), runnerId, name, now: now() },
        runnerTokenHash: `hash-${vmId}`,
      }),
    );
    runners.set(vmId, runnerId);
    await db.transaction(function* (q) {
      yield* noteRunnerSeenSteps(q, runnerId, now());
      if (runner) yield* recordRunnerHostStatusSteps(q, runnerId, { runnerVersion: runner }, now());
      const bindings = (yield* listAgentBindingsSteps(q, workspace.id))
        .filter((one) => one.runnerId === runnerId)
        .map(({ id, agent }) => ({ bindingId: id, agent }));
      const said = { protocol: RUNNER_MEMORY_ACCOUNT_PROTOCOL, bindings };
      yield* recordRunnerAccountCapabilitySteps(q, runnerId, said, now());
    });
    await answerProbe(runnerId);
  };
  const driver = {
    ...vmProvider,
    create: async (...call: Parameters<typeof vmProvider.create>) => {
      await vmProvider.create(...call);
      if (boots && vmProvider.vms.has(call[0])) await boot(call[0]);
    },
  };
  const controlPlane = () => createIssueVmSweep(db, { drivers: { [PROVIDER]: driver }, now });
  const machines = controlPlane();
  /* Why: One pass takes the VM away from its runner, and the next one asks the provider to delete it. */
  const sweep = async (times = 2) => {
    for (let round = 0; round < times; round += 1) {
      await machines();
      clock.advance(1_000);
    }
  };

  const helpers = createRunnerHelpers({
    ...{ store: db, now },
    credentials: (runnerId, sent) => work.attachCredentials(runnerId, sent),
  });
  const wanted: Omit<IssueVmLook, "workspaceId" | "executionId" | "now"> = {
    memberUserId: userId,
    providers: [PROVIDER],
    repository: { name: REPOSITORY, read: () => ({ packages: [], providers: [PROVIDER] }) },
    profile: { agent: "claude", model, ...(provider === "anthropic" ? {} : { provider }) },
    prompt: "Why does it fail?",
    look: {
      ...{ repository: REPOSITORY, commit: COMMIT, minutes: 20 },
      answer: { type: "object", properties: { why: { type: "string" } }, required: ["why"] },
    },
  };
  const endings: string[] = [];
  const kind: ExecutionKind = lookKind({
    store: db,
    jobOf: () => Promise.resolve(wanted),
    stepSteps: (q, { id, workspaceId: of }, job) =>
      lookOnIssueVmSteps(q, { ...job, workspaceId: of, executionId: id, now: now() }, helpers),
    async ended({ id }) {
      endings.push(id);
    },
  });

  const start = (key_: string, more: Partial<NewExecution> = {}) =>
    db.transaction((q) =>
      startExecutionSteps(
        q,
        {
          ...{ workspaceId: workspace.id, team: null, kind: "look", key: key_, input: {} },
          ...{ changes: false, allowedBy: userId, limitMs: 24 * 3_600_000, ...more },
        },
        now(),
      ),
    );
  const claim = (workerId = "one") =>
    db.run((q) =>
      claimNextJobSteps(q, { now: now(), queues: [EXECUTION_QUEUE], leaseMs: LEASE, workerId }),
    );
  const pass = async (workerId?: string, run = kind.run, others: ExecutionKinds = {}) => {
    const job = await claim(workerId);
    const kinds = { look: { run }, ...others };
    if (job) await workOnExecution(db, clock, kinds, job, new AbortController().signal);
    return job !== null;
  };
  const read = async (id: string) => (await db.run((q) => executionSteps(q, id))) as Execution;
  const vmOf = async (executionId: string) =>
    (await vms()).find((vm) => vm.executionId === executionId);
  const stop = (id: string) =>
    db.transaction((q) => cancelExecutionSteps(q, id, "Stopped.", now()));
  const later = async (ms: number) => {
    clock.advance(ms);
    await seen();
  };
  /* Invariant: Until the runner has the job. It never waits in real time. */
  const sent = async (id: string, others?: ExecutionKinds) => {
    for (let round = 0; round < 6; round += 1) {
      await pass(undefined, undefined, others);
      const { dispatchId } = await read(id);
      if (dispatchId) return dispatchId;
      await machines();
      for (const runnerId of runners.values()) await answerProbe(runnerId);
      await later(10_000);
    }
    throw new Error(`Not sent: ${JSON.stringify(await read(id))}`);
  };
  const answer = async (commandId: string, more: Partial<RunnerHelperResult> = {}) => {
    const { row, command } = await commandOf(commandId);
    return helpers.submit(row.runnerId, {
      ...{ executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", commandId, role: "implementer", text: "" },
      ...{ stopReason: "end_turn", timedOut: false, cancelled: false, authRequired: false },
      agentExited: true,
      account: command.account,
      look: { answer: { why: "A leak." }, commands: ["bun test"], commit: COMMIT },
      ...more,
    } as RunnerHelperResult);
  };
  const commandOf = async (id: string) => {
    const [row] = await db.run((q) =>
      q.all(q.orm.select().from(q.t.runnerHelper).where(eq(q.t.runnerHelper.id, id))),
    );
    const { payload } = (
      typeof row!.envelope === "string" ? JSON.parse(row!.envelope) : row!.envelope
    ) as { payload: Record<string, unknown> };
    return { row: row!, command: payload };
  };
  return {
    ...{
      db,
      clock,
      now,
      userId,
      workspaceId: workspace.id,
      provider: vmProvider,
      keyAccount,
      runners,
      driver,
      helpers,
      queue,
    },
    ...{
      wanted,
      kind,
      endings,
      machines,
      sweep,
      controlPlane,
      start,
      claim,
      pass,
      read,
      vms,
      vmOf,
    },
    ...{ stop, later, sent, answer, commandOf, boot },
    async close() {
      await machines.stop();
      await close();
      rmSync(secretsDir, { recursive: true });
    },
  };
}
export type LookWorld = Awaited<ReturnType<typeof lookWorld>>;

/* Why: The workspace's key of a provider, as an admin adds it. */
async function workspaceKey(db: Db, secretsDir: string, id: string, provider: string) {
  const agent = "claude";
  const data = Buffer.from(JSON.stringify({ kind: "api_key", agent, key: KEY })).toString("base64");
  return db.transaction(function* (q) {
    const accountId = yield* addProviderKeyAccountSteps(q, {
      ...{ workspaceId: id, ownerUserId: null, agent, provider, label: provider, now: NOW },
    });
    yield* writeAgentCredentialSteps(q, secretsDir, {
      ...{ accountId, runnerId: null, version: 1, now: NOW, signInMethod: provider },
      ...{ auth: "api_key", blob: JSON.stringify([{ path: API_KEY_FILE, data }]) },
    });
    return accountId;
  });
}
