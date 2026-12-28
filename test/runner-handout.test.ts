import { TEST_AGENTS } from "./agent-facts";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  listAgentBindings,
  postgresDb,
  recordRunnerAgentsSteps,
  recordAccountObservationSteps,
  saveRunProfileSteps,
  writeAgentAuthSteps,
} from "../src/db";
import { createRunnerWork, RunnerWorkFencedError } from "../src/runner-work";
import { RunnerCommandEnvelopeSchema } from "../src/runner-protocol";
import { tempHome } from "./helpers";
import { inferenceModels, TEST_INFERENCE } from "./inference-catalogue";
import { ownAgents } from "./plugin-sources";
import { seed, signInFixtureRunner, CURRENT_RUNNER_RELEASE } from "./pglite-fixtures";
import { runnerWorkFixture } from "./runner-work-fixture";

test("assignment and redelivery recheck the admitted program, workspace and account", async () => {
  const f = await runnerWorkFixture();
  try {
    const { db, runnerId, workspaceId } = f;
    const command = f.runCommand(1);
    const { agent } = command.profile;
    await signInFixtureRunner(db, runnerId, agent);
    const binding = (await listAgentBindings(db, workspaceId)).find(
      (row) => row.runnerId === runnerId && row.agent === agent,
    )!;
    const { accountId } = binding;
    command.account = { accountId, bindingId: binding.id };
    const secretsDir = join(tempHome(), "secrets");
    const now = () => f.clock.at;
    const lasting = Buffer.from(JSON.stringify({ exp: now() / 1000 + 3600 })).toString("base64url");
    const rotate = (version: number) =>
      db.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId,
          runnerId: null,
          version,
          now: now(),
          signInMethod: "device",
          blob: JSON.stringify([
            {
              path: ".codex/auth.json",
              data: Buffer.from(
                JSON.stringify({ tokens: { access_token: `e30.${lasting}.${version}` } }),
              ).toString("base64"),
            },
          ]),
        }),
      );
    await rotate(2);
    const row = { id: agent, version: "1.0.0", label: "Codex" };
    let agents: (typeof row)[] = [];
    const restart = () =>
      createRunnerWork({
        store: postgresDb(db.orm, TEST_AGENTS, undefined, undefined, (id) =>
          id === workspaceId ? agents : [],
        ),
        eventKey: Buffer.alloc(32, 7),
        now,
        secretsDir,
        agents: ownAgents(),
      });
    const report = (version: string) =>
      db.transaction((q) =>
        recordRunnerAgentsSteps(q, runnerId, [{ agent, version, status: "current" }], now()),
      );
    const work = restart();
    await report("2.0.0");
    await expect(work.assign(command)).rejects.toThrow("coding agent");
    agents = [row];
    const save = (name: string) =>
      db.transaction((q) =>
        saveRunProfileSteps(
          q,
          command.runId,
          { profiles: { implementer: { agent: name } } },
          now(),
        ),
      );
    await save("claude");
    await expect(work.assign(command)).rejects.toThrow("coding agent");
    await save(agent);
    const { envelope } = await work.assign(command);
    const receive = () => restart().commands(runnerId);
    const [sent] = await receive();
    expect(RunnerCommandEnvelopeSchema.safeParse(sent).success).toBe(true);
    expect(sent?.credential?.version).toBe(2);
    expect(await f.work.commands(runnerId)).toEqual([]);
    await save("claude");
    expect(await receive()).toEqual([]);
    await save(agent);
    agents = [];
    expect(await receive()).toEqual([]);
    expect(await restart().attachCredentials(runnerId, [envelope])).toEqual([]);
    // Why: A job names the agent and no version, so an update of the plugin changes nothing.
    agents = [{ ...row, version: "1.1.0" }];
    expect(await receive()).toHaveLength(1);
    const host = (runnerVersion: string) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.runnerHostStatus)
          .set({ runnerVersion })
          .where(eq(q.t.runnerHostStatus.runnerId, runnerId)),
      );
    await host("0.0.1");
    expect(await receive()).toEqual([]);
    await host(CURRENT_RUNNER_RELEASE);
    const enable = (enabled: number) =>
      seed(db, (q) =>
        q.orm.update(q.t.agentAccount).set({ enabled }).where(eq(q.t.agentAccount.id, accountId)),
      );
    await enable(0);
    expect(await receive()).toEqual([]);
    await enable(1);
    expect((await receive())[0]?.credential?.version).toBe(2);
    const remove = (removedAt: number | null) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.agentAccountBinding)
          .set({ removedAt })
          .where(eq(q.t.agentAccountBinding.id, binding.id)),
      );
    await remove(now());
    expect(await receive()).toEqual([]);
    await remove(null);
    expect((await receive())[0]?.credential?.version).toBe(2);
    const mark = (health: string) =>
      db.transaction((q) =>
        writeAgentAuthSteps(
          q,
          accountId,
          JSON.stringify({ state: "signed-in", version: 2, health, failures: 1 }),
        ),
      );
    await mark("auth-expired");
    expect((await receive()).length).toBe(0);
    await mark("ok");
    expect((await receive())[0]?.credential?.version).toBe(2);
    const login = { bindingId: binding.id, source: "login_check" as const, now: now() };
    await db.transaction((q) =>
      recordAccountObservationSteps(q, {
        ...login,
        sourceId: "expired",
        observedAt: now(),
        state: "auth_required",
      }),
    );
    expect((await receive()).length).toBe(0);
    await db.transaction((q) =>
      recordAccountObservationSteps(q, {
        ...login,
        sourceId: "restored",
        observedAt: now() + 1,
        state: "ok",
        clears: ["auth"],
      }),
    );
    expect((await receive())[0]?.credential?.version).toBe(2);
    // Why: Paws renews a sign-in while its work waits, and the work then gets the new one.
    await rotate(3);
    expect((await receive())[0]?.credential?.version).toBe(3);
  } finally {
    await f.close();
  }
});

test("a provider's key goes out with the signed route until the key or the provider changes", async () => {
  const f = await runnerWorkFixture();
  try {
    const { db, runnerId, workspaceId } = f;
    const command = f.runCommand(1);
    const agent = "codex";
    const model = "maker/one";
    await signInFixtureRunner(db, runnerId, agent);
    const binding = (await listAgentBindings(db, workspaceId)).find(
      (row) => row.runnerId === runnerId && row.agent === agent,
    )!;
    const { accountId } = binding;
    const account = (values: { signInMethod?: string; routeRevision?: number }) =>
      seed(db, (q) =>
        q.orm
          .update(q.t.agentAccount)
          .set({ auth: "api_key", ...values })
          .where(eq(q.t.agentAccount.id, accountId)),
      );
    await seed(db, inferenceModels("north", { model }));
    const secretsDir = join(tempHome(), "secrets");
    const now = () => f.clock.at;
    const key = { kind: "api_key", agent, key: "example-key" };
    await db.transaction((q) =>
      writeAgentCredentialSteps(q, secretsDir, {
        accountId,
        runnerId: null,
        version: 2,
        now: now(),
        blob: JSON.stringify([
          {
            path: ".paws/api-key.json",
            data: Buffer.from(JSON.stringify(key)).toString("base64"),
          },
        ]),
      }),
    );
    await db.transaction((q) =>
      recordRunnerAgentsSteps(q, runnerId, [{ agent, version: "2.0.0", status: "current" }], now()),
    );
    await db.transaction((q) =>
      saveRunProfileSteps(q, command.runId, { profiles: { implementer: { agent } } }, now()),
    );
    await account({ signInMethod: "north", routeRevision: 1 });
    let providers = TEST_INFERENCE.providers;
    const open = () =>
      createRunnerWork({
        store: postgresDb(
          db.orm,
          TEST_AGENTS,
          undefined,
          undefined,
          () => [{ id: agent, version: "1.0.0", label: "Codex" }],
          { ...TEST_INFERENCE, providers },
        ),
        eventKey: Buffer.alloc(32, 7),
        now,
        secretsDir,
        agents: ownAgents(),
      });
    command.profile = { agent, model };
    command.account = {
      accountId,
      bindingId: binding.id,
      route: {
        accountId,
        agent,
        provider: "north",
        protocol: "openai-responses",
        baseUrl: "https://north.example/api/v1",
        model,
        revision: 1,
      },
    };
    await open().assign(command);
    const receive = () => open().commands(runnerId);

    const [sent] = await receive();
    expect(sent?.credential?.version).toBe(2);
    expect(sent!.payload).toMatchObject({ account: command.account });
    const file = sent!.credential!.files![0]!;
    expect(JSON.parse(Buffer.from(file.data, "base64").toString())).toEqual({
      ...key,
      provider: "north",
    });
    // Why: A runner that restarted asks again for the key of the command that it holds.
    const again = () => open().refreshCredential(runnerId, { accountId, commandId: command.id });
    expect(await again()).toEqual({ state: "ready", version: 2, files: [file] });

    await account({ routeRevision: 2 });
    expect(await receive()).toEqual([]);
    await expect(again()).rejects.toThrow(RunnerWorkFencedError);
    await account({ routeRevision: 1 });
    await account({ signInMethod: "south" });
    expect(await receive()).toEqual([]);
    await account({ signInMethod: "north" });
    providers = providers.map((row) =>
      row.name === "north"
        ? { ...row, endpoints: { "openai-responses": "https://moved.example/v1" } }
        : row,
    );
    expect(await receive()).toEqual([]);
    providers = TEST_INFERENCE.providers;
    expect(await receive()).toHaveLength(1);
  } finally {
    await f.close();
  }
});
