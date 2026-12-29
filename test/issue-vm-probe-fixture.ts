import { and, asc, eq, isNull } from "drizzle-orm";
import {
  insertIssueVmSteps,
  recordRunnerAgentsSteps,
  setIssueVmRunnerSteps,
  type ProbeProfile,
} from "../src/db";
import { createRunnerHealth } from "../src/runner-health";
import { createRunnerModels } from "../src/runner-models";
import {
  agentListText,
  agentTarget,
  type RunnerAccountCapability,
  type RunnerCommand,
} from "../src/runner-protocol";
import { createRunnerWork } from "../src/runner-work";
import { declaredProgram } from "./agent-package";
import { tempStore } from "./pglite";
import { reportFixtureBindings, seed, signInFixtureRunner } from "./pglite-fixtures";
import { NOW, workspaceWithRunners } from "./runner-slot-fixture";

type HealthCommand = Extract<RunnerCommand, { type: "probe" | "login_check" }>;

export const MODELS: Record<string, string[]> = {
  claude: ["sonnet", "opus"],
  codex: ["gpt-6-luna", "gpt-6.2-sol"],
};
export const OPUS: ProbeProfile = { agent: "claude", model: "opus" };
export const SOL: ProbeProfile = { agent: "codex", model: "gpt-6.2-sol" };

/* Why: The services are wired as `openRunnerServices` wires them. Nothing here runs a periodic pass by itself. */
export async function probedVms() {
  const { db, close } = await tempStore();
  const { pair, queue, workspace, userId } = await workspaceWithRunners(db);
  const clock = { now: NOW };
  const now = () => clock.now;
  const work = createRunnerWork({
    store: db,
    now,
    eventKey: Buffer.alloc(32),
    onAgentsInstalled: (id) => models.refresh(id),
  });
  const onResult = { run: (id: string): Promise<void> => models.refresh(id) };
  const health = createRunnerHealth({ store: db, work, now, onResult: (id) => onResult.run(id) });
  const models = createRunnerModels({ store: db, work, now });

  const seen = (runnerId: string) =>
    seed(db, (q) =>
      q.orm.update(q.t.runner).set({ lastSeenAt: clock.now }).where(eq(q.t.runner.id, runnerId)),
    );
  const accountOf = async (runnerId: string, agent: string) => {
    const [row] = await db.run((q) => {
      const { agentAccountBinding: b } = q.t;
      return q.all(
        q.orm
          .select({ accountId: b.accountId })
          .from(b)
          .where(and(eq(b.runnerId, runnerId), eq(b.agent, agent), isNull(b.removedAt))),
      );
    });
    return row!.accountId;
  };
  const vm = async (
    itemId: string,
    options: { agents?: string[]; listed?: string[]; sharesWith?: string } = {},
  ) => {
    const { agents = ["claude"], listed, sharesWith } = options;
    const runnerId = await pair(`vm-${itemId}`, 1, null);
    for (const agent of agents) await signInFixtureRunner(db, runnerId, agent);
    if (sharesWith) {
      for (const agent of agents) {
        const accountId = await accountOf(sharesWith, agent);
        await seed(db, (q) => {
          const { agentAccountBinding: b } = q.t;
          return q.orm
            .update(b)
            .set({ accountId })
            .where(and(eq(b.runnerId, runnerId), eq(b.agent, agent)));
        });
      }
      await reportFixtureBindings(db, workspace.id, runnerId, NOW);
    }
    await seen(runnerId);
    await queue(itemId);
    await db.transaction(function* (q) {
      const id = yield* insertIssueVmSteps(q, {
        workspaceId: workspace.id,
        memberUserId: userId,
        itemId,
        provider: "host",
        spec: {
          vcpus: 4,
          memoryGb: 8,
          diskGb: null,
          packages: [],
          probeAgent: agents[0]!,
          probeProfiles: agents.map((agent) => ({ agent, model: null })),
        },
        now: NOW,
      });
      yield* setIssueVmRunnerSteps(q, { id, runnerId });
      if (!listed) return;
      const sha256 = Bun.randomUUIDv7().replaceAll("-", "").repeat(2);
      const list = agentListText(
        listed.map((agent) => agentTarget(declaredProgram(agent, "2.0.0", true))),
      );
      yield* q.exec(q.orm.insert(q.t.agentList).values({ sha256, list }));
      yield* q.exec(
        q.orm.update(q.t.issueVm).set({ agentsSha256: sha256 }).where(eq(q.t.issueVm.id, id)),
      );
    });
    return runnerId;
  };

  const commands = async (runnerId: string, open = false) => {
    const rows = await db.run((q) => {
      const { runnerCommand: c, runnerHealthResult: h } = q.t;
      return q.all(
        q.orm
          .select({ envelope: c.envelope, answered: h.commandId })
          .from(c)
          .leftJoin(h, eq(h.commandId, c.id))
          .where(eq(c.runnerId, runnerId))
          .orderBy(asc(c.ordinal)),
      );
    });
    return rows
      .filter(({ answered }) => !open || answered === null)
      .map(({ envelope }) => (envelope as { payload: HealthCommand }).payload)
      .filter(({ type }) => type === "probe" || type === "login_check");
  };
  const named = (command: HealthCommand) =>
    command.type === "probe"
      ? `${command.profile.agent} ${command.profile.model ?? "default"}`
      : `${command.agent} login`;
  const answer = async (
    command: HealthCommand,
    given: { offers?: string[]; error?: string; signedIn?: boolean } = {},
  ) => {
    const agent = command.type === "probe" ? command.profile.agent : command.agent;
    const signedIn = given.signedIn ?? !given.error;
    const offers = given.offers ?? MODELS[agent]!;
    const model = (command.type === "probe" && command.profile.model) || offers[0]!;
    return health.submit(command.runnerId, {
      executionId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      commandId: command.id,
      role: "implementer",
      stopReason: given.error ? "error" : "end_turn",
      timedOut: false,
      cancelled: false,
      authRequired: false,
      agentExited: true,
      ...(command.account ? { account: command.account } : {}),
      ...(given.error ? { errorMessage: given.error } : {}),
      ...(command.type === "login_check"
        ? { login: { agent, authenticated: signedIn, method: signedIn ? "subscription" : "none" } }
        : given.error
          ? {}
          : {
              identity: { session: "s", model, provider: agent },
              models: offers.map((id) => ({ id, name: id })),
              efforts: [{ id: "high", name: "High" }],
            }),
    });
  };
  return {
    db,
    clock,
    work,
    health,
    models,
    onResult,
    vm,
    queue,
    seen,
    commands,
    answer,
    accountOf,
    userId,
    names: async (runnerId: string) => (await commands(runnerId)).map(named),
    open: async (runnerId: string) => (await commands(runnerId, true)).map(named),
    next: async (runnerId: string) => (await commands(runnerId, true))[0]!,
    async later(ms: number, ...runnerIds: string[]) {
      clock.now += ms;
      for (const id of runnerIds) await seen(id);
    },
    installed: (runnerId: string, agent: string, version = "2.0.0") =>
      db.transaction((q) =>
        recordRunnerAgentsSteps(q, runnerId, [{ agent, version, status: "current" }], clock.now),
      ),
    async beat(runnerId: string, agent: string, status: "installing" | "current" | "failed") {
      const no = undefined;
      const accounts = await db.run((q) => {
        const { runnerAccountCapability: c } = q.t;
        return q.one(q.orm.select().from(c).where(eq(c.runnerId, runnerId)));
      });
      const agents = [{ agent, version: "2.0.0", status }];
      await work.heartbeat(
        ...([runnerId, 1, {}, no, no, no, agents, no, no, no, no] as const),
        accounts as unknown as RunnerAccountCapability,
      );
    },
    catalog: (runnerId: string) =>
      db.run((q) => {
        const { agentModelCatalog: m } = q.t;
        return q.all(
          q.orm
            .select({
              model: m.model,
              version: m.agentVersion,
              accountId: m.accountId,
              updatedAt: m.updatedAt,
            })
            .from(m)
            .where(eq(m.runnerId, runnerId))
            .orderBy(asc(m.model)),
        );
      }),
    close,
  };
}
export type ProbedVms = Awaited<ReturnType<typeof probedVms>>;
