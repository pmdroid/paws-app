import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunnerDaemon } from "../src/runner-daemon";
import { initializeRunnerAuthority, startRunnerListener } from "../src/runner-identity";
import {
  CONTROL_PLANE_PROTOCOL_LEVEL,
  RunnerHelperResultSchema,
  signRunnerCommand,
  takeRejectedFields,
  withRejectedFields,
  type RunnerCommand,
  type RunnerHelperResult,
  type RunnerHostStatus,
} from "../src/runner-protocol";
import { serverIdentity } from "./local/runner-daemon";

const NOV_7 = RunnerHelperResultSchema.omit({ interrupted: true, replies: true, startWork: true });
const HELPER_ID = "b6b0a3f2-3f5f-4f5e-9f7a-1c2d3e4f5a6b";
const result: RunnerHelperResult = {
  executionId: "0".repeat(26),
  commandId: HELPER_ID,
  role: "implementer",
  stopReason: "end_turn",
  timedOut: false,
  cancelled: false,
  interrupted: false,
  authRequired: false,
  agentExited: true,
  text: "done",
  replies: ["On it."],
  startWork: "The plan.",
};

async function withControlPlane(
  level: string | undefined,
  run: (plane: {
    daemon: ReturnType<typeof openRunnerDaemon>;
    accepted: unknown[];
    logged: string[];
    level: string | undefined;
    heartbeats: Record<string, unknown>[];
    daemonRoot: string;
    packages?: string[];
  }) => Promise<void>,
  sampleHost?: () => RunnerHostStatus,
  packageManifest?: string,
  fake: { refuses?: readonly string[]; now?: () => number; manageSystemPackages?: boolean } = {},
) {
  const refuses = fake.refuses ?? ["healthFailure", "upgradingTo"];
  const root = mkdtempSync(join(tmpdir(), "paws-control-plane-level-"));
  const authority = await initializeRunnerAuthority(join(root, "issuer"));
  const server = await serverIdentity(join(root, "server"));
  const signingKey = generateKeyPairSync("ed25519");
  const publicKeyPem = signingKey.publicKey.export({ type: "spki", format: "pem" }).toString();
  const identity = { runnerId: "runner-local", workspaceId: "workspace-local" };
  const active = new Set<string>();
  const accepted: unknown[] = [];
  const logged: string[] = [];
  const heartbeats: Record<string, unknown>[] = [];
  const at = Date.now();
  const command: RunnerCommand = {
    ...identity,
    id: HELPER_ID,
    type: "helper",
    issuedAt: at,
    expiresAt: at + 60_000,
    sessionId: "session",
    sessionGeneration: 1,
    purpose: "classify",
    profile: { agent: "claude", model: "fixture-model" },
    prompt: "Classify this request without tools",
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
  const listener = await startRunnerListener({
    tls: { ...server, ca: authority.certificate },
    authorize: (peer) => active.has(peer.fingerprint),
    log: (line) => logged.push(line),
    takeLogDetail: takeRejectedFields,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/heartbeat") {
        const body = (await request.json()) as Record<string, unknown>;
        heartbeats.push(body);
        if (refuses.some((field) => field in body))
          return Response.json({ error: "denied" }, { status: 403 });
        return Response.json({
          leases: [],
          fenced: [],
          protocolLevel: plane.level,
          packages: plane.packages,
          ...(request.url.includes("agentImplementations=1") && { agentImplementations: true }),
        });
      }
      if (path === "/v1/helper-commands") {
        const signed = signRunnerCommand({
          keyId: "coordinator",
          privateKey: signingKey.privateKey,
          command,
        });
        return Response.json({ commands: [signed] });
      }
      try {
        accepted.push(NOV_7.parse(await request.json()));
        return Response.json({ duplicate: false });
      } catch (error) {
        return withRejectedFields(Response.json({ error: "denied" }, { status: 403 }), error);
      }
    },
  });
  const address = enrollment.address();
  if (!address || typeof address === "string") throw new Error("Enrollment has no port");
  const daemonRoot = join(root, "daemon");
  const daemon = openRunnerDaemon({
    root: daemonRoot,
    manageSystemPackages: fake.manageSystemPackages,
    controlPlaneUrl: `https://localhost:${address.port}`,
    runnerApiUrl: `https://localhost:${listener.port}`,
    serverCa: server.cert,
    ...(sampleHost ? { sampleHost } : {}),
    ...(packageManifest ? { packageManifest } : {}),
    ...(fake.now ? { now: fake.now } : {}),
  });
  const plane = {
    daemon,
    accepted,
    logged,
    level,
    heartbeats,
    daemonRoot,
    packages: undefined as string[] | undefined,
  };
  try {
    await daemon.enroll("level-proof", "t".repeat(43));
    await daemon.pollHelperCommands();
    await run(plane);
  } finally {
    daemon.close();
    await listener.stop();
    enrollment.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test("the listener's 403 line names the schema paths that failed", async () => {
  await withControlPlane(CONTROL_PLANE_PROTOCOL_LEVEL, async ({ daemon, logged }) => {
    const error = await daemon.postHelperResult(result).catch((caught) => caught);
    expect(error.status).toBe(403);
    const line = logged.find((entry) => entry.includes("/result answered 403"));
    for (const field of ["interrupted", "replies", "startWork"]) expect(line).toContain(field);
  });
}, 30_000);

test("a heartbeat a Paws without health reporting refuses is sent again without it", async () => {
  const failure = "EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'";
  await withControlPlane(
    CONTROL_PLANE_PROTOCOL_LEVEL,
    async ({ daemon, heartbeats }) => {
      heartbeats.length = 0;
      await daemon.heartbeat();
      expect(heartbeats.map((body) => body.healthFailure)).toEqual([failure, undefined]);
      expect(heartbeats[1]).toMatchObject({ runnerVersion: "1.4.0" });
    },
    () => ({ runnerVersion: "1.4.0", healthFailure: failure }),
  );
}, 30_000);

test("a heartbeat skips the shape a Paws refused until the retry interval passes", async () => {
  const failure = "EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'";
  let clock: number | undefined;
  await withControlPlane(
    CONTROL_PLANE_PROTOCOL_LEVEL,
    async ({ daemon, heartbeats }) => {
      clock = Date.now();
      const sent = async () => {
        heartbeats.length = 0;
        await daemon.heartbeat();
        return heartbeats.map((body) => body.healthFailure);
      };
      expect(await sent()).toEqual([failure, undefined]);
      expect(await sent()).toEqual([undefined]);
      clock += 9 * 60_000;
      expect(await sent()).toEqual([undefined]);
      clock += 60_000;
      expect(await sent()).toEqual([failure, undefined]);
      expect(await sent()).toEqual([undefined]);
    },
    () => ({ runnerVersion: "1.4.0", healthFailure: failure }),
    undefined,
    { now: () => clock ?? Date.now() },
  );
}, 30_000);

test("a health pulse between two heartbeats keeps the agent packages in the next report", async () => {
  await withControlPlane(CONTROL_PLANE_PROTOCOL_LEVEL, async ({ daemon, heartbeats }) => {
    const agents = [
      {
        ...{ agent: "codex", version: "1.0.0", status: "current" as const, target: "t".repeat(64) },
        implementation: {
          ...{ kind: "package" as const, package: "@pmdroid/paws-plugin-codex" },
          ...{ version: "1.1.0", sha256: "a".repeat(64) },
        },
      },
    ];
    const report = () => daemon.heartbeat(undefined, undefined, agents);
    await report();
    heartbeats.length = 0;
    await report();
    await daemon.heartbeat();
    await report();
    expect(heartbeats.map((body) => body.agents)).toEqual([agents, undefined, agents]);
  });
}, 30_000);

test("a heartbeat keeps its health failure when a Paws refuses a different field", async () => {
  const failure = "EACCES: permission denied, lstat '/var/lib/paws-agent/.local/share'";
  await withControlPlane(
    CONTROL_PLANE_PROTOCOL_LEVEL,
    async ({ daemon, heartbeats }) => {
      heartbeats.length = 0;
      await daemon.heartbeat();
      expect(heartbeats.map((body) => [body.healthFailure, "accounts" in body])).toEqual([
        [failure, true],
        [undefined, true],
        [failure, false],
      ]);
      heartbeats.length = 0;
      await daemon.heartbeat();
      expect(heartbeats.map((body) => [body.healthFailure, "accounts" in body])).toEqual([
        [failure, false],
      ]);
    },
    () => ({ runnerVersion: "1.4.0", healthFailure: failure }),
    undefined,
    { refuses: ["accounts"] },
  );
}, 30_000);

test("a heartbeat reports a newer unpacked runner package, and drops it for a Paws that refuses it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "paws-package-manifest-"));
  const manifest = join(dir, "manifest.json");
  try {
    await withControlPlane(
      CONTROL_PLANE_PROTOCOL_LEVEL,
      async ({ daemon, heartbeats }) => {
        const sent = async (content?: string) => {
          if (content !== undefined) writeFileSync(manifest, content);
          heartbeats.length = 0;
          await daemon.heartbeat();
          return heartbeats.map((body) => body.upgradingTo);
        };
        expect(await sent()).toEqual([undefined]);
        expect(await sent('{"format":1,"version":"1.4.1"}')).toEqual(["1.4.1", undefined]);
        expect(heartbeats[1]).toMatchObject({ runnerVersion: "1.4.0" });
        expect(await sent('{"format":1,"version":"1.10.0"}')).toEqual([undefined]);
        for (const same of ['{"format":1,"version":"1.4.0"}', '{"version":"1.3.9"}', "{}", "x"])
          expect(await sent(same)).toEqual([undefined]);
      },
      () => ({ runnerVersion: "1.4.0" }),
      manifest,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("a runner below the control plane's level says so after a heartbeat, in either deploy order", async () => {
  await withControlPlane(
    "0.1.108",
    async (plane) => {
      expect(plane.daemon.belowMinimum()).toBe(false);
      await plane.daemon.heartbeat();
      expect(plane.daemon.belowMinimum()).toBe(true);
      plane.level = "0.1.107";
      await plane.daemon.heartbeat();
      expect(plane.daemon.belowMinimum()).toBe(false);
      plane.level = undefined;
      await plane.daemon.heartbeat();
      expect(plane.daemon.belowMinimum()).toBe(false);
    },
    () => ({ runnerVersion: "0.1.107" }),
  );
}, 30_000);

test("personal runner heartbeats stage changed package lists and fall back when status is refused", async () => {
  await withControlPlane(
    CONTROL_PLANE_PROTOCOL_LEVEL,
    async (plane) => {
      const requests = join(plane.daemonRoot, "package-requests.json");
      plane.packages = ["libc6-dev"];
      await plane.daemon.heartbeat();
      expect(JSON.parse(readFileSync(requests, "utf8"))).toEqual(["libc6-dev"]);
      const inode = statSync(requests).ino;
      const status = [{ name: "libc6-dev", state: "installed", version: "2.39", error: null }];
      writeFileSync(join(plane.daemonRoot, "package-status.json"), JSON.stringify(status));
      plane.heartbeats.length = 0;
      await plane.daemon.heartbeat();
      expect(plane.heartbeats.map((body) => body.packages)).toEqual([status, undefined]);
      expect(statSync(requests).ino).toBe(inode);
      plane.packages = undefined;
      plane.heartbeats.length = 0;
      await plane.daemon.heartbeat();
      expect(plane.heartbeats.map((body) => body.packages)).toEqual([undefined]);
      expect(statSync(requests).ino).toBe(inode);
      plane.packages = ["libc6-dev\n"];
      await expect(plane.daemon.heartbeat()).rejects.toThrow();
      expect(statSync(requests).ino).toBe(inode);
      plane.packages = [];
      await plane.daemon.heartbeat();
      expect(JSON.parse(readFileSync(requests, "utf8"))).toEqual([]);
    },
    undefined,
    undefined,
    { refuses: ["packages"], manageSystemPackages: true },
  );
}, 30_000);
