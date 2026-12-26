import { eq } from "drizzle-orm";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { consumeWorkspaceBootstrap, putWorkspaceUser } from "../../src/db";
import { startServer } from "../../src/server";
import {
  createWorkspaceAccess,
  issueWorkspaceBootstrap,
  issueWorkspaceSession,
  workspaceId,
  workspaceTokenHash,
  WORKSPACE_COOKIE,
  type WorkspaceAccess,
} from "../../src/workspace";
import { tempStore } from "../pglite";

type Observe = (name: string, passed: boolean, observed: unknown) => void;

export async function probeWorkspaceRuntime(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  await probeWorkspaceHttpDrain(observe);
  const key = join(root, "local.key");
  const cert = join(root, "local.crt");
  const certificate = Bun.spawnSync(
    [
      "/usr/bin/openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-config",
      "/dev/null",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { env: { PATH: "/usr/bin:/bin", HOME: root } },
  );
  if (certificate.exitCode !== 0) throw new Error("Local TLS fixture generation failed.");
  chmodSync(key, 0o600);
  for (const mode of ["legacy", "public", "pending", "pending-stop", "failed", "no-tls"] as const) {
    const home = join(root, mode);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", "test/fixtures/workspace-runtime-process.ts", mode],
      {
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        env: {
          PATH: process.env.PATH,
          HOME: home,
          KYOTOAGENT_ROOT: home,
          PAWS_HOME: home,
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-paws-verification-bus",
          PAWS_PUBLIC_URL: "https://localhost",
          ...(mode === "legacy"
            ? {}
            : {
                PAWS_PUBLIC_DASHBOARD: "1",
                PAWS_SIGN_IN: "linear",
                ...(mode === "no-tls" ? {} : { PAWS_TLS_KEY_PATH: key, PAWS_TLS_CERT_PATH: cert }),
                LINEAR_MODE: "agent-session",
                LINEAR_CLIENT_ID: "client",
                LINEAR_CLIENT_SECRET: "client-secret-marker",
                LINEAR_ACCESS_TOKEN: "fixture-access",
                LINEAR_APP_USER_ID: "app",
                PAWS_WEBHOOKS: "true",
                LINEAR_WEBHOOK_SECRET: "fixture-webhook",
              }),
          ...(mode === "failed" ? { PAWS_VERIFY_INSTALL_FAIL: "1" } : {}),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const timeout = setTimeout(() => child.kill(), 15_000);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      writeFileSync(join(root, `${mode}.log`), stdout + stderr);
      if (code !== 0) throw new Error(`Runtime ${mode} fixture exited ${code}: ${stderr}`);
      const observations = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
        name: string;
        passed: boolean;
        observed: unknown;
      }[];
      for (const value of observations) observe(value.name, value.passed, value.observed);
    } finally {
      clearTimeout(timeout);
      child.kill();
      await child.exited;
    }
  }
}

async function probeWorkspaceHttpDrain(observe: Observe) {
  const { db, close } = await tempStore();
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
    name: "Workspace",
    userId,
    tokenHash: workspaceTokenHash(await issueWorkspaceBootstrap(db, "org", now)),
    now,
  });
  const session = await issueWorkspaceSession(db, {
    userId,
    workspaceId: workspace.id,
    now,
  });
  const ready = Promise.withResolvers<WorkspaceAccess>();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let readCompleted = false;
  let error: string | null = null;
  const server = startServer({
    hostname: "127.0.0.1",
    port: 0,
    db,
    webhooks: false,
    workspaceAccess: ready.promise,
    runnerControl: async () => {
      entered.resolve();
      await gate.promise;
      try {
        await db.run((q) =>
          q.one(
            q.orm
              .select({ id: q.t.workspace.id })
              .from(q.t.workspace)
              .where(eq(q.t.workspace.id, workspace.id)),
          ),
        );
        readCompleted = true;
      } catch (caught) {
        error = String(caught);
      }
      return Response.json({ readCompleted });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const access = createWorkspaceAccess({
    store: db,
    publicUrl: origin,
    clientId: "client",
    installedOrganization: { id: "org", name: "Workspace" },
    memberships: {
      async installation() {
        return { id: "org", name: "Workspace" };
      },
      async member(organizationId, linearUserId) {
        return {
          organizationId,
          userId: linearUserId,
          active: true,
          guest: false,
          admin: false,
          teamIds: [],
        };
      },
    },
  });
  ready.resolve(access);
  const response = fetch(`${origin}/api/runners/drain-proof`, {
    headers: { cookie: `${WORKSPACE_COOKIE}=${session.token}` },
  }).catch(() => null);
  await entered.promise;
  let stopped = false;
  const stopping = Promise.all([server.stop(true), access.stop()]).then(async () => {
    await close();
    stopped = true;
  });
  await Bun.sleep(10);
  const waited = !stopped;
  gate.resolve();
  await Promise.all([stopping, response]);
  observe(
    "HTTP shutdown joins an already authenticated async callback before SQLite closes",
    waited && stopped && readCompleted && error === null,
    { waited, stopped, readCompleted, error },
  );
}
