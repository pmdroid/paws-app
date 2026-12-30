import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeAgentCredentialSteps } from "../src/credentials";
import {
  recordLinearInstallation,
  createAgentAccountSteps,
  writeAgentAuthSteps,
  type Q,
} from "../src/db";
import { openRunnerAccountHome, RunnerAccountHomeError } from "../src/runner-execution";
import { createRunnerHelpers } from "../src/runner-helpers";
import {
  runnerCommandEnvelope,
  type RunnerAccount,
  type RunnerCommand,
  type RunnerCommandEnvelope,
} from "../src/runner-protocol";
import { createRunnerWork, createRunnerWorkHttp } from "../src/runner-work";
import {
  describePglite,
  json,
  seed,
  withoutForeignKeys,
  type PgliteTestDb,
} from "./pglite-fixtures";
import { ownAgents } from "./plugin-sources";
import { signInRunnerAccount } from "./runner-account-home";
import { seedRunner } from "./runner-rows";

const NOW = 1_800_000_000_000;
const open: PgliteTestDb[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const handle of open.splice(0)) await handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const files = (data: string) => [
  { path: ".codex/auth.json", data: Buffer.from(data).toString("base64") },
];
const signedIn = (access: string) =>
  JSON.stringify({ tokens: { access_token: codexAccess(access), refresh_token: "" } });
const codexAccess = (name: string) =>
  `e30.${Buffer.from(JSON.stringify({ exp: NOW / 1000 + 3600 })).toString("base64url")}.${name}`;
const sign = (command: RunnerCommand) => runnerCommandEnvelope(command);
const common = (id: string) => ({
  id,
  runnerId: "R",
  workspaceId: "acme",
  issuedAt: NOW,
  expiresAt: NOW + 60_000,
});
const loginCheck = (id: string, account: RunnerAccount): RunnerCommand => ({
  ...common(id),
  type: "login_check",
  agent: "codex",
  account,
});
const helper = (id: string, account: RunnerAccount): RunnerCommand => ({
  ...common(id),
  type: "helper",
  sessionId: "session",
  sessionGeneration: 0,
  purpose: "conversation",
  profile: { agent: "codex", model: "fixture-model" },
  prompt: "Continue.",
  conversation: { itemId: "item", runId: "run", resumeSessionId: "resume" },
  account,
});

describePglite((connect) => {
  test("an unusable sign-in fails only its own command on every delivery path", async () => {
    const handle = await connect();
    open.push(handle);
    const { db } = handle;
    await withoutForeignKeys(db);
    const root = mkdtempSync(join(tmpdir(), "paws-unusable-"));
    dirs.push(root);
    await seed(
      db,
      (q) =>
        q.orm
          .insert(q.t.workspace)
          .values({ id: "acme", linearOrganizationId: "acme", name: "acme", createdAt: 0 }),
      (q) =>
        q.orm
          .insert(q.t.workspaceUser)
          .values({ id: "owner", linearUserId: "owner", name: "Owner", email: "owner@x" }),
      (q) =>
        q.orm.insert(q.t.workspaceMember).values({
          workspaceId: "acme",
          userId: "owner",
          role: "admin",
          source: "manual",
          active: 1,
          checkedAt: 0,
        }),
    );
    await seedRunner(db, "R");
    await recordLinearInstallation(db, {
      organizationId: "acme",
      oauthClientId: "app",
      appUserId: "user",
      sessionId: "session",
      teamId: "team",
      observedAtMs: NOW,
    });
    const secretsDir = join(root, "secrets");
    const account = async (label: string, blob: string, central: boolean) => {
      const { id } = await db.transaction((q) =>
        createAgentAccountSteps(q, {
          ownerUserId: "owner",
          workspaceId: "acme",
          agent: "codex",
          now: NOW,
        }),
      );
      await db.transaction((q) =>
        writeAgentCredentialSteps(q, secretsDir, {
          accountId: id,
          runnerId: central ? null : "R",
          version: 1,
          blob: JSON.stringify(files(blob)),
          now: NOW,
          signInMethod: "device",
        }),
      );
      if (central)
        await db.transaction((q) =>
          writeAgentAuthSteps(q, id, JSON.stringify({ state: "signed-in" })),
        );
      return { accountId: id, bindingId: `binding-${label}` };
    };
    const first = await account("first", signedIn("first"), false);
    const second = await account("second", signedIn("second"), false);
    const unusable = await account("unusable", "{}", true);

    const work = createRunnerWork({
      store: db,
      eventKey: randomBytes(32),
      secretsDir,
      agents: ownAgents(),
      now: () => NOW,
    });
    const credentials = (runnerId: string, envelopes: RunnerCommandEnvelope[]) =>
      work.attachCredentials(runnerId, envelopes);
    const helpers = createRunnerHelpers({
      store: db,
      now: () => NOW,
      credentials,
    });
    const workHttp = createRunnerWorkHttp(work);
    const get = (path: string) => new Request(`https://runner${path}`, { method: "GET" });
    const helperCommands = async () => {
      const response = (await helpers.fetch(get("/v1/helper-commands"), "R"))!;
      return {
        status: response.status,
        commands: ((await response.json()) as { commands?: RunnerCommandEnvelope[] }).commands,
      };
    };

    const plantedHome = join(root, "agent-home");
    mkdirSync(plantedHome, { mode: 0o700 });
    signInRunnerAccount(plantedHome, "codex", first);
    mkdirSync(join(plantedHome, ".codex"));
    writeFileSync(join(plantedHome, ".codex", "auth.json"), '{"token":"ambient"}');

    const expectBatch = (
      delivered: RunnerCommandEnvelope[],
      expected: [string, RunnerAccount][],
    ) => {
      expect(delivered.map((envelope) => envelope.payload.id)).toEqual(expected.map(([id]) => id));
      for (const [index, [, owner]] of expected.entries()) {
        const envelope = delivered[index]!;
        if (owner === unusable) {
          expect(envelope.credential).toBeUndefined();
          expect(() => openRunnerAccountHome(plantedHome, owner, "codex")).toThrow(
            RunnerAccountHomeError,
          );
          continue;
        }
        expect(envelope.credential?.version).toBe(1);
        expect(envelope.credential!.files).toEqual(
          files(signedIn(owner === first ? "first" : "second")),
        );
      }
    };

    for (const position of [0, 1, 2]) {
      const owners = [first, second];
      owners.splice(position, 0, unusable);
      const batch = (path: string) =>
        owners.map((owner, index): [string, RunnerAccount] => [
          `${path}${position}x${index}`,
          owner,
        ]);

      const ordinary = batch("command");
      expectBatch(
        await work.attachCredentials(
          "R",
          ordinary.map(([id, owner]) => sign(loginCheck(id, owner))),
        ),
        ordinary,
      );

      const helped = batch("helper");
      await seed(db, (q) => q.orm.delete(q.t.runnerHelper));
      await seed(
        db,
        ...helped.map(
          ([id, owner]) =>
            (q: Q) =>
              q.orm.insert(q.t.runnerHelper).values({
                id,
                runnerId: "R",
                workspaceId: "acme",
                sessionId: "session",
                sessionGeneration: 0,
                runnerFence: 0,
                purpose: "conversation",
                envelope: json(db, sign(helper(id, owner))),
                expiresAt: NOW + 60_000,
              }),
        ),
      );
      const delivered = await helperCommands();
      expect(delivered.status).toBe(200);
      expectBatch(delivered.commands!, helped);
    }

    await seed(db, (q) =>
      q.orm.insert(q.t.runnerCommand).values({
        id: "routine",
        runnerId: "R",
        kind: "login_check",
        envelope: json(db, sign(loginCheck("routine", unusable))),
        expiresAt: NOW + 60_000,
      }),
    );
    const polled = (await workHttp(get("/v1/commands"), "R"))!;
    expect(polled.status).toBe(200);
    expectBatch(((await polled.json()) as { commands: RunnerCommandEnvelope[] }).commands, [
      ["routine", unusable],
    ]);

    await seed(db, (q) => q.orm.update(q.t.runner).set({ fence: 1 }));
    expect((await helperCommands()).commands).toEqual([]);
    await seed(db, (q) => q.orm.update(q.t.runner).set({ fence: 0 }));

    await seed(db, (q) => q.orm.update(q.t.workspaceMember).set({ revokedAt: NOW }));
    expect((await workHttp(get("/v1/commands"), "R"))!.status).toBe(403);
    expect((await helperCommands()).status).toBe(409);
  }, 30_000);
});
