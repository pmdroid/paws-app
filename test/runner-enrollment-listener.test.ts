import { afterAll, beforeAll, expect, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { get, request } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { consumeWorkspaceBootstrap, putWorkspaceUser, type Db } from "../src/db";
import { openRunnerCoordinator } from "../src/runner-coordinator";
import { startEnrollmentListener } from "../src/runner-coordinator/enrollment-listener";
import { openRunnerDaemon } from "../src/runner-daemon";
import { issueWorkspaceBootstrap, workspaceId, workspaceTokenHash } from "../src/workspace";
import { createRunnerCaFixture } from "./local/runner-ca";
import { tempStore } from "./pglite";

const DASHBOARD = "https://dashboard.paws.invalid";
const root = mkdtempSync(join(tmpdir(), "paws-enrollment-listener-"));
const fixture = createRunnerCaFixture(join(root, "tls"), "DNS:localhost,IP:127.0.0.1");
const server = fixture.issue("server");
const stranger = createRunnerCaFixture(join(root, "stranger"), "DNS:localhost");

type Coordinator = Awaited<ReturnType<typeof openRunnerCoordinator>>;
type Principal = Parameters<Coordinator["browser"]>[1];
let db: Db;
let closeDb: () => Promise<void>;
let principal: Principal;
let coordinator: Coordinator;
const open = (overrides: Partial<Parameters<typeof openRunnerCoordinator>[0]> = {}) =>
  openRunnerCoordinator({
    db,
    eventKey: Buffer.alloc(32, 7),
    root: join(root, "identity"),
    enrollment: {
      url: "https://localhost",
      listener: { tls: server.tls, hostname: "127.0.0.1", port: 0 },
    },
    onError: () => {},
    publicUrl: DASHBOARD,
    ...overrides,
  });
const withListener = (url: string, port = 0) =>
  open({
    enrollment: { url, listener: { hostname: "127.0.0.1", port, tls: server.tls } },
    serverCa: fixture.ca,
  });

beforeAll(async () => {
  ({ db, close: closeDb } = await tempStore());
  const now = Date.now();
  const userId = await putWorkspaceUser(db, {
    id: workspaceId(),
    linearUserId: "owner",
    name: "Owner",
    email: "owner@example.invalid",
  });
  const workspace = await consumeWorkspaceBootstrap(db, {
    id: workspaceId(),
    organizationId: "org",
    name: "Fixture",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  principal = {
    workspaceId: workspace.id,
    userId,
    role: "admin",
    authenticatedAt: now,
    teamIds: [],
  };
  const reserved = await withListener("https://localhost:1");
  const port = reserved.enrollmentPort!;
  await reserved.stop();
  coordinator = await withListener(`https://localhost:${port}`, port);
}, 30_000);

afterAll(async () => {
  await coordinator.stop();
  await closeDb();
  rmSync(root, { recursive: true, force: true });
});

type Offer = {
  token: string;
  config: { controlPlaneUrl: string; serverCa?: string };
};

async function offer(from: Coordinator, name: string): Promise<Offer> {
  const response = await from.browser(
    new Request("https://localhost/api/runners/enrollments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, kind: "vm_host" }),
    }),
    principal,
    [],
  );
  expect(response!.status).toBe(200);
  return (await response!.json()) as Offer;
}

function daemon(name: string, config: Offer["config"]) {
  return openRunnerDaemon({
    root: join(root, name),
    ...config,
    allowedRepositories: ["local/fixture"],
  });
}

function ask(port: number, method: string, path: string, body?: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const sent = request(
      { host: "127.0.0.1", port, method, path, ca: fixture.ca, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

test("a runner joins over the listener with only the settings Paws gives it", async () => {
  const { token, config } = await offer(coordinator, "Joins");
  expect(config).toEqual({
    controlPlaneUrl: `https://localhost:${coordinator.enrollmentPort}`,
    serverCa: fixture.ca,
  });
  const runner = daemon("joins", config);
  try {
    expect((await runner.enroll("joins", token)).phase).toBe("paired");
    await runner.heartbeat();
    const dashboard = new URL(DASHBOARD).hostname;
    expect(JSON.stringify([config, runner.status()])).not.toContain(dashboard);
    const kept = readdirSync(join(root, "joins"), { recursive: true, withFileTypes: true }).filter(
      (entry) => entry.isFile(),
    );
    expect(kept.length).toBeGreaterThan(0);
    for (const file of kept)
      expect(readFileSync(join(file.parentPath, file.name)).includes(dashboard)).toBe(false);
  } finally {
    runner.close();
  }
});

test("a used token and a CA that did not sign the certificate both fail", async () => {
  const { token, config } = await offer(coordinator, "Refused");
  const distrusting = daemon("distrusting", { ...config, serverCa: stranger.ca });
  await expect(distrusting.enroll("distrusting", token)).rejects.toThrow(
    /certificate|self.signed|issuer/i,
  );
  distrusting.close();
  const first = daemon("first", config);
  expect((await first.enroll("first", token)).phase).toBe("paired");
  first.close();
  const second = daemon("second", config);
  await expect(second.enroll("second", token)).rejects.toThrow("401");
  expect(second.status().phase).toBe("unpaired");
  second.close();
});

test("every other path and method answers 404", async () => {
  const port = coordinator.enrollmentPort!;
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/health"],
    ["GET", "/issues"],
    ["GET", "/auth/github"],
    ["GET", "/api/runners"],
    ["POST", "/api/runners/enrollments"],
    ["POST", "/webhooks/linear"],
    ["GET", "/api/runner-enrollments"],
    ["PUT", "/api/runner-enrollments"],
    ["POST", "/api/runner-enrollments/"],
    ["POST", "/api/runner-enrollments/../runners"],
  ] as const)
    expect([path, (await ask(port, method, path)).status]).toEqual([path, 404]);
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/api/runners"],
  ] as const)
    expect(JSON.parse((await ask(port, method, path)).body)).toEqual({
      service: "paws",
      error: "Not found.",
    });
  expect((await ask(port, "GET", "/v1/commands")).status).toBe(403);
  expect((await ask(port, "POST", "/api/runner-enrollments", "{}")).status).toBe(400);
  expect((await ask(port, "POST", "/api/runner-enrollments?a=1", "{}")).status).toBe(400);
});

test("a VM on a tailnet still recognizes Paws at /health", async () => {
  expect((await ask(coordinator.enrollmentPort!, "GET", "/health")).body).toContain(
    '"service":"paws"',
  );
});

test("an enrollment over plain HTTP gets no answer and leaves the token unused", async () => {
  const { token, config } = await offer(coordinator, "Plain");
  const port = coordinator.enrollmentPort!;
  const answer = await new Promise<string>((resolve) => {
    let text = "";
    const socket = connect(port, "127.0.0.1", () => {
      const body = JSON.stringify({ token, name: "plain" });
      socket.write(
        `POST /api/runner-enrollments HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
    });
    socket.on("data", (chunk) => (text += chunk.toString("latin1")));
    socket.on("error", () => {});
    socket.on("close", () => resolve(text));
  });
  expect(answer).not.toContain("HTTP/1.1 2");
  expect(() => daemon("plain-origin", { ...config, controlPlaneUrl: "http://localhost" })).toThrow(
    "serverCa needs an https controlPlaneUrl",
  );
  expect(() => daemon("ftp-origin", { ...config, controlPlaneUrl: "ftp://localhost" })).toThrow(
    "HTTP or HTTPS origin",
  );
  const runner = daemon("plain", config);
  expect((await runner.enroll("plain", token)).phase).toBe("paired");
  runner.close();
});

test("a plain http address lets a runner join and work without TLS", async () => {
  const reserved = await open({
    enrollment: {
      url: "http://localhost:1",
      listener: { hostname: "127.0.0.1", port: 0, tls: null },
    },
  });
  const port = reserved.enrollmentPort!;
  await reserved.stop();
  const plain = await open({
    enrollment: {
      url: `http://localhost:${port}`,
      listener: { hostname: "127.0.0.1", port, tls: null },
    },
  });
  try {
    const { token, config } = await offer(plain, "Plain HTTP");
    expect(config).toEqual({ controlPlaneUrl: `http://localhost:${port}` });
    const runner = daemon("plain-http", config);
    try {
      expect((await runner.enroll("plain-http", token)).phase).toBe("paired");
      await runner.heartbeat();
      expect(runner.status().phase).toBe("paired");
    } finally {
      runner.close();
    }
    const dashboard = new URL(DASHBOARD).hostname;
    expect(JSON.stringify(config)).not.toContain(dashboard);
    const origin = `http://127.0.0.1:${port}`;
    for (const path of ["/", "/api/runners"])
      expect((await fetch(`${origin}${path}`)).status).toBe(404);
    expect((await fetch(`${origin}/v1/commands`)).status).toBe(403);
    const refused = await plain.http.api(new Request(`http://localhost:${port}/v1/commands`));
    expect(refused.status).toBe(400);
    const enrollment = new Request(`http://localhost:${port}/api/runner-enrollments`, {
      method: "POST",
      body: "{}",
    });
    expect(await (await plain.http.hostEnrollment(enrollment)).json()).toEqual({
      error: "HTTPS is required.",
    });
  } finally {
    await plain.stop();
  }
});

test("a reload serves the new certificate", async () => {
  const renewed = fixture.issue("renewed");
  const served = () =>
    new Promise<string>((resolve, reject) => {
      get(
        { host: "127.0.0.1", port: coordinator.enrollmentPort!, ca: fixture.ca, agent: false },
        (response) => {
          resolve((response.socket as TLSSocket).getPeerCertificate().fingerprint256);
          response.resume();
        },
      ).on("error", reject);
    });
  expect(await served()).toBe(new X509Certificate(server.tls.cert).fingerprint256);
  await coordinator.reloadTls(renewed.tls);
  expect(await served()).toBe(new X509Certificate(renewed.tls.cert).fingerprint256);
  const { token, config } = await offer(coordinator, "Renewed");
  const runner = daemon("renewed", config);
  expect((await runner.enroll("renewed", token)).phase).toBe("paired");
  await runner.heartbeat();
  runner.close();
});

test("a failed request answers 500 without the reason", async () => {
  const listener = await startEnrollmentListener(
    { hostname: "127.0.0.1", port: 0, tls: server.tls },
    {
      enroll: () => Promise.reject(new Error("private detail")),
      api: () => Promise.reject(new Error("private detail")),
    },
  );
  try {
    const answer = await ask(listener.port, "POST", "/api/runner-enrollments", "{}");
    expect(answer).toEqual({ status: 500, body: '{"error":"The request failed."}' });
    expect(await ask(listener.port, "GET", "/v1/commands")).toEqual(answer);
  } finally {
    await listener.stop();
  }
});

test("a taken port stops the coordinator", async () => {
  await expect(withListener("https://localhost:1", coordinator.enrollmentPort!)).rejects.toThrow();
});

test("without the listener a public Paws names its own address and adds no CA", async () => {
  const plain = await open({ enrollment: null });
  try {
    expect(plain.enrollmentPort).toBeNull();
    expect((await offer(plain, "Public")).config).toEqual({
      controlPlaneUrl: DASHBOARD,
    });
  } finally {
    await plain.stop();
  }
});
