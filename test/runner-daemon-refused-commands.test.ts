import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunnerDaemon } from "../src/runner-daemon";
import { RunnerCommandSchema, signRunnerCommand } from "../src/runner-protocol";
import { initializeRunnerAuthority, startRunnerListener } from "../src/runner-identity";
import { serverIdentity } from "./local/runner-daemon";

const identity = { runnerId: "runner-local", workspaceId: "workspace-local" };
const at = Date.now();
const profile = { agent: "claude", model: "fixture-model" };

const taskWithUnknownKey = {
  ...identity,
  id: "01J0000000000000000000TASK",
  type: "task",
  issuedAt: at,
  expiresAt: at + 60_000,
  runId: "run",
  itemId: "item",
  generation: 1,
  sessionId: "session",
  sessionGeneration: 1,
  taskModeGeneration: 1,
  purpose: "plan",
  profile,
  prompt: "Plan the project.",
  futureTools: [{ name: "consult_agent", description: "Ask another agent.", inputSchema: {} }],
};
const helperWithUnknownPurpose = {
  ...identity,
  id: "01J0000000000000000000HELP",
  type: "helper",
  issuedAt: at,
  expiresAt: at + 60_000,
  sessionId: "session",
  sessionGeneration: 1,
  purpose: "future_consult",
  profile,
  prompt: "What would you change?",
};

const integrity = `sha512-${"D".repeat(86)}==`;
const program = {
  id: "program-1",
  agent: "sample-agent",
  version: "1.0.0",
  integrity,
  nativeVersion: null,
  packages: [{ name: "@acme/acp-agent", version: "1.0.0", integrity }],
  program: {
    package: "@acme/acp-agent",
    command: "dist/acp.js",
    args: [],
    limitPhrases: [],
    restoresSessions: false,
  },
};
const pluginTurn = {
  ...identity,
  id: "01J0000000000000000000TURN",
  type: "run",
  issuedAt: at,
  expiresAt: at + 60_000,
  runId: "run",
  itemId: "item",
  generation: 1,
  repository: { id: "fixture/repository", baseSha: "a".repeat(40) },
  account: { accountId: "account", bindingId: "binding" },
  profile: { agent: program.agent, model: null },
  provider: {
    providerId: program.agent,
    implementationVersion: "1.0.0",
    runnerIntegrationId: "plugin",
    program,
    settingsSnapshotId: "a".repeat(64),
  },
  prompt: "Implement the issue",
};

test("a task key or helper purpose the runner's strict schema does not know is neither stored nor acknowledged, and a plugin turn waits until its program is ready", async () => {
  const root = mkdtempSync(join(tmpdir(), "paws-daemon-refused-"));
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const server = await serverIdentity(join(root, "server"));
  const signingKey = generateKeyPairSync("ed25519");
  const publicKeyPem = signingKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const active = new Set<string>();
  const requests: string[] = [];
  const signed = (payload: unknown) => {
    const bytes = Buffer.from(JSON.stringify(payload));
    return {
      keyId: "coordinator",
      payload: bytes.toString("base64url"),
      signature: sign(null, bytes, signingKey.privateKey).toString("base64url"),
    };
  };
  const enrollment = createServer(server, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const issued = await authority.issue(JSON.parse(Buffer.concat(chunks).toString()).csr);
    active.add(issued.fingerprint);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        ...identity,
        status: "approved",
        certificate: issued.pem,
        authority: authority.certificate,
        signingKeys: [{ keyId: "coordinator", publicKeyPem }],
      }),
    );
  });
  await new Promise<void>((resolve) => enrollment.listen(0, "127.0.0.1", resolve));
  let mixed = false;
  let turn = false;
  let ready = true;
  const listener = await startRunnerListener({
    tls: { ...server, ca: authority.certificate },
    authorize: (peer) => active.has(peer.fingerprint),
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/v1/heartbeat") return Response.json({ leases: [], fenced: [] });
      if (turn)
        return Response.json({
          commands: [
            {
              ...signRunnerCommand({
                command: RunnerCommandSchema.parse(pluginTurn),
                keyId: "coordinator",
                privateKey: signingKey.privateKey,
              }),
              credential: { version: 1, sealed: "c2VhbGVk" },
            },
          ],
        });
      if (mixed) {
        const { futureTools: _, ...task } = taskWithUnknownKey;
        const valid = (value: unknown) =>
          signRunnerCommand({
            command: RunnerCommandSchema.parse(value),
            keyId: "coordinator",
            privateKey: signingKey.privateKey,
          });
        return Response.json({
          commands: [
            valid({ ...task, profile: { ...profile, agent: "grok" } }),
            valid({
              ...task,
              id: "01J0000000000000000000WIRE",
              profile: { ...profile, agent: "sample-agent" },
            }),
            valid({ ...task, id: "01J0000000000000000000NEXT" }),
          ],
        });
      }
      if (path === "/v1/commands") return Response.json({ commands: [signed(taskWithUnknownKey)] });
      if (path === "/v1/helper-commands")
        return Response.json({ commands: [signed(helperWithUnknownPurpose)] });
      return Response.json({ error: "unknown" }, { status: 404 });
    },
  });
  const address = enrollment.address();
  if (!address || typeof address === "string") throw new Error("Enrollment has no port");
  const daemon = openRunnerDaemon({
    root: join(root, "daemon"),
    controlPlaneUrl: `https://localhost:${address.port}`,
    runnerApiUrl: `https://localhost:${listener.port}`,
    serverCa: server.cert,
    programReady: (row) => row.target === program.id && ready,
  });
  try {
    await daemon.enroll("refused-proof", "t".repeat(43));
    for (let poll = 0; poll < 2; poll++) {
      expect(await daemon.pollCommands()).toMatchObject({
        commands: [],
        rejected: ["invalid_payload"],
      });
      expect(await daemon.pollHelperCommands()).toMatchObject({
        commands: [],
        rejected: ["invalid_payload"],
      });
    }
    expect(daemon.pendingCommands()).toEqual([]);
    expect(requests.filter((path) => path.startsWith("/v1/commands"))).toEqual([
      "/v1/commands",
      "/v1/commands",
    ]);
    expect(requests.filter((path) => path.startsWith("/v1/helper-commands"))).toEqual([
      "/v1/helper-commands",
      "/v1/helper-commands",
    ]);
    mixed = true;
    expect(await daemon.pollCommands()).toMatchObject({
      rejected: ["grok_no_longer_supported", "unknown_agent"],
      commands: [{ id: "01J0000000000000000000NEXT", profile }],
    });

    turn = true;
    ready = false;
    await daemon.heartbeat(undefined, undefined, [
      { agent: program.agent, version: program.version, status: "current", target: program.id },
    ]);
    const refused = await daemon.pollCommands();
    expect(refused.rejected).toEqual(["unknown_agent"]);
    expect(refused.commands.map((command) => command.id)).not.toContain(pluginTurn.id);
    ready = true;
    const taken = await daemon.pollCommands();
    expect(taken.rejected).toEqual([]);
    expect(taken.commands.map((command) => command.id)).toContain(pluginTurn.id);
  } finally {
    daemon.close();
    await listener.stop();
    enrollment.close();
    rmSync(root, { recursive: true, force: true });
  }
});
