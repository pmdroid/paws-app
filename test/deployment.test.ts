import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresDb } from "../src/db";
import {
  loadPublicTls,
  publicTlsProxy,
  PROXY_RUNNER_TLS_REQUIRED,
  reloadPublicTls,
  validateTlsRenewal,
  type PublicTls,
} from "../src/deployment";
import { startPaws } from "../src/index";
import { startServer } from "../src/server";
import { createWorkspaceAccess, type WorkspaceAccess } from "../src/workspace";
import { withLinearSignIn } from "./linear-browser-sign-in";
import { tempHome } from "./helpers";
import { createPublicTlsFixture, probePublicTls } from "./local/public-tls";
import { createRunnerCaFixture } from "./local/runner-ca";
import { pgliteDb } from "./pglite";

const root = mkdtempSync(join(tmpdir(), "paws-public-tls-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function freePorts(count: number) {
  const servers = Array.from({ length: count }, () =>
    Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response() }),
  );
  const ports = servers.map((server) => server.port!);
  await Promise.all(servers.map((server) => server.stop(true)));
  return ports;
}

describe("direct public HTTPS configuration", () => {
  test("local defaults and webhook public URL do not enable public dashboard TLS", () => {
    expect(loadPublicTls({})).toBeUndefined();
    expect(loadPublicTls({ PAWS_PUBLIC_URL: "https://webhook.example.invalid" })).toBeUndefined();
    expect(() => loadPublicTls({ PAWS_PUBLIC_DASHBOARD: "1" })).toThrow("requires");
  });

  test("rejects incomplete paths, relative paths, exposed keys and mismatched material", () => {
    const files = createPublicTlsFixture(join(root, "validation"));
    const other = createPublicTlsFixture(join(root, "other"));
    expect(() => loadPublicTls({ PAWS_TLS_KEY_PATH: files.PAWS_TLS_KEY_PATH })).toThrow(
      "both be absolute",
    );
    expect(() => loadPublicTls({ ...files, PAWS_TLS_KEY_PATH: "relative.key" })).toThrow(
      "both be absolute",
    );
    expect(() => loadPublicTls({ ...files, PAWS_TLS_KEY_PATH: other.PAWS_TLS_KEY_PATH })).toThrow(
      "valid and match",
    );
    for (const mode of [0o644, 0o640, 0o700]) {
      chmodSync(files.PAWS_TLS_KEY_PATH, mode);
      expect(() => loadPublicTls(files)).toThrow("owner-only");
    }
    chmodSync(files.PAWS_TLS_KEY_PATH, 0o600);
    writeFileSync(files.PAWS_TLS_CERT_PATH, "invalid certificate");
    expect(() => loadPublicTls(files)).toThrow("valid and match");
  });

  test("real TLS verifies the configured certificate and serves HTTPS", async () => {
    const observations: boolean[] = [];
    await probePublicTls(root, (_name, passed) => observations.push(passed));
    expect(observations).toEqual([true, true]);
  });
});

describe("public HTTPS terminated by a proxy", () => {
  const proxied = {
    PAWS_HOST: "127.0.0.1",
    PAWS_PORT: "0",
    PAWS_PUBLIC_DASHBOARD: "1",
    PAWS_PUBLIC_TLS: "proxy",
    PAWS_SIGN_IN: "linear",
    PAWS_PUBLIC_URL: "https://paws.example",
    LINEAR_CLIENT_ID: "fixture-client",
    LINEAR_CLIENT_SECRET: "fixture-client-secret",
    LINEAR_ORGANIZATION_ID: "org",
  };

  test("starts without a certificate and answers health over plain HTTP", async () => {
    const paws = await startPaws({ ...proxied, PAWS_HOME: tempHome() });
    try {
      const response = await fetch(`http://127.0.0.1:${paws.server.port}/health`, {
        headers: { host: "paws.example" },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, service: "paws" });
    } finally {
      await paws.stop();
    }
  });

  test("refuses an HTTP origin, certificate paths, runner control and unknown modes", async () => {
    const start = (env: Record<string, string>) =>
      startPaws({ ...proxied, PAWS_HOME: tempHome(), ...env });
    await expect(start({ PAWS_PUBLIC_URL: "http://paws.example" })).rejects.toThrow(
      "Public dashboard requires an HTTPS origin in PAWS_PUBLIC_URL.",
    );
    for (const path of ["PAWS_TLS_KEY_PATH", "PAWS_TLS_CERT_PATH"])
      await expect(start({ [path]: "/etc/paws/tls" })).rejects.toThrow(
        "PAWS_PUBLIC_TLS=proxy does not use PAWS_TLS_KEY_PATH or PAWS_TLS_CERT_PATH",
      );
    await expect(start({ PAWS_PUBLIC_TLS: "yes" })).rejects.toThrow(
      "PAWS_PUBLIC_TLS must be proxy or unset",
    );
    expect(publicTlsProxy({})).toBe(false);
  });

  describe("runner URL and certificate", () => {
    const files = createPublicTlsFixture(join(root, "runner"));
    const other = createPublicTlsFixture(join(root, "runner-other"));
    const runner = {
      PAWS_RUNNER_HOST: "127.0.0.1",
      PAWS_RUNNER_URL: "https://localhost:8788",
      PAWS_RUNNER_TLS_KEY_PATH: files.PAWS_TLS_KEY_PATH,
      PAWS_RUNNER_TLS_CERT_PATH: files.PAWS_TLS_CERT_PATH,
    };
    const start = (env: Record<string, string | undefined>) =>
      startPaws({ ...proxied, PAWS_HOME: tempHome(), ...runner, ...env });

    test("proxy mode refuses runner control without its URL and both certificate paths", async () => {
      for (const missing of [
        { PAWS_RUNNER_URL: undefined },
        { PAWS_RUNNER_TLS_KEY_PATH: undefined, PAWS_RUNNER_TLS_CERT_PATH: undefined },
        { PAWS_RUNNER_URL: undefined, PAWS_RUNNER_TLS_CERT_PATH: undefined },
      ])
        await expect(start(missing)).rejects.toThrow(PROXY_RUNNER_TLS_REQUIRED);
    });

    test("PAWS_RUNNER_URL must be an HTTPS origin and needs PAWS_RUNNER_HOST", async () => {
      for (const url of [
        "http://localhost:8788",
        "https://localhost:8788/runner",
        "https://user@localhost:8788",
        "https://localhost:8788/?a=1",
        "localhost:8788",
      ])
        await expect(start({ PAWS_RUNNER_URL: url })).rejects.toThrow(
          "PAWS_RUNNER_URL must be an HTTPS origin.",
        );
      await expect(start({ PAWS_RUNNER_HOST: undefined })).rejects.toThrow(
        "require PAWS_RUNNER_HOST",
      );
    });

    test("a runner certificate that does not cover PAWS_RUNNER_URL fails startup", async () => {
      await expect(start({ PAWS_RUNNER_URL: "https://paws.example.ts.net:8788" })).rejects.toThrow(
        "Runner HTTPS certificate does not cover paws.example.ts.net",
      );
    });

    test("certificate renewal validates the runner certificate", () => {
      const env = { ...proxied, PAWS_HOME: tempHome(), ...runner };
      expect(() => validateTlsRenewal(env)).not.toThrow();
      expect(() =>
        validateTlsRenewal({ ...env, PAWS_RUNNER_TLS_KEY_PATH: other.PAWS_TLS_KEY_PATH }),
      ).toThrow("Runner TLS certificate and private key must be valid and match");
      expect(() =>
        validateTlsRenewal({ ...env, PAWS_RUNNER_URL: "https://paws.example.ts.net:8788" }),
      ).toThrow("paws.example.ts.net");
    });
  });

  describe("the private enrollment address", () => {
    const NAMES = "DNS:join.paws.invalid,DNS:runner.paws.invalid,IP:127.0.0.1";
    const fixture = createRunnerCaFixture(join(root, "enrollment"), NAMES);
    const stranger = createRunnerCaFixture(join(root, "enrollment-other"), NAMES);
    const { keyPath, certPath, tls } = fixture.issue("server");
    const local = {
      PAWS_HOST: "127.0.0.1",
      PAWS_PORT: "0",
      PAWS_WEBHOOKS: "false",
      PAWS_RUNNER_HOST: "0.0.0.0",
      PAWS_RUNNER_PORT: "0",
      PAWS_RUNNER_TLS_KEY_PATH: keyPath,
      PAWS_RUNNER_TLS_CERT_PATH: certPath,
      PAWS_RUNNER_ENROLLMENT_HOST: "0.0.0.0",
      PAWS_RUNNER_ENROLLMENT_PORT: "0",
      PAWS_RUNNER_ENROLLMENT_URL: "https://join.paws.invalid:8789",
      PAWS_RUNNER_CA_PATH: fixture.caPath,
    };
    const start = (env: Record<string, string | undefined>) =>
      startPaws({ ...local, PAWS_HOME: tempHome(), ...env });

    test("a certificate that does not cover the enrollment address stops the start and says so", async () => {
      const uncovered = { PAWS_RUNNER_ENROLLMENT_URL: "https://elsewhere.paws.invalid:8789" };
      const message =
        "Runner HTTPS certificate does not cover elsewhere.paws.invalid from PAWS_RUNNER_ENROLLMENT_URL.";
      await expect(start(uncovered)).rejects.toThrow(message);
      expect(() => validateTlsRenewal({ ...local, PAWS_HOME: tempHome(), ...uncovered })).toThrow(
        message,
      );
    });

    test("a setting that could not work is refused by name", async () => {
      for (const [env, message] of [
        [{ PAWS_RUNNER_ENROLLMENT_URL: undefined }, "must be set together"],
        [{ PAWS_RUNNER_ENROLLMENT_HOST: undefined }, "must be set together"],
        [{ PAWS_RUNNER_HOST: undefined }, "require PAWS_RUNNER_HOST"],
        [
          { PAWS_RUNNER_ENROLLMENT_URL: "http://join.paws.invalid:8789" },
          "PAWS_RUNNER_ENROLLMENT_URL must be an HTTPS origin.",
        ],
        [{ PAWS_RUNNER_ENROLLMENT_HOST: "127.0.0.1" }, "PAWS_RUNNER_ENROLLMENT_HOST must be"],
        [{ PAWS_RUNNER_ENROLLMENT_HOST: "::1" }, "PAWS_RUNNER_ENROLLMENT_HOST must be"],
        [
          { PAWS_RUNNER_ENROLLMENT_URL: "https://localhost:8789" },
          "PAWS_RUNNER_ENROLLMENT_URL must name",
        ],
        [
          { PAWS_PUBLIC_URL: "https://join.paws.invalid:8789" },
          "must not be the dashboard's address",
        ],
        [{ PAWS_RUNNER_ENROLLMENT_PORT: "x" }, "PAWS_RUNNER_ENROLLMENT_PORT must be"],
        [
          { PAWS_RUNNER_TLS_KEY_PATH: undefined, PAWS_RUNNER_TLS_CERT_PATH: undefined },
          "PAWS_RUNNER_ENROLLMENT_HOST needs PAWS_RUNNER_TLS_KEY_PATH",
        ],
        [{ PAWS_RUNNER_CA_PATH: stranger.caPath }, "not signed by the CA"],
        [{ PAWS_RUNNER_CA_PATH: keyPath }, "PAWS_RUNNER_CA_PATH must be a readable PEM"],
        [
          { PAWS_RUNNER_ENROLLMENT_HOST: undefined, PAWS_RUNNER_ENROLLMENT_URL: undefined },
          "Runner control requires the public HTTPS dashboard",
        ],
      ] as const)
        await expect(start(env)).rejects.toThrow(message);
    });

    test("a dashboard on loopback starts beside the listener and never answers on it", async () => {
      const [runnerPort, enrollmentPort] = await freePorts(2);
      const paws = await start({
        PAWS_RUNNER_PORT: String(runnerPort),
        PAWS_RUNNER_ENROLLMENT_PORT: String(enrollmentPort),
      });
      try {
        await paws.ready;
        expect(paws.server.hostname).toBe("127.0.0.1");
        const origin = `https://127.0.0.1:${enrollmentPort}`;
        const post = { method: "POST", body: "{}", tls: { ca: fixture.ca } };
        expect((await fetch(`${origin}/api/runner-enrollments`, post)).status).toBe(400);
        for (const path of ["/", "/health", "/issues", "/api/runners"])
          expect((await fetch(`${origin}${path}`, { tls: { ca: fixture.ca } })).status).toBe(404);
        expect((await fetch(`http://127.0.0.1:${paws.server.port}/health`)).status).not.toBe(404);
        const renewed = fixture.issue("renewed").tls;
        expect(await paws.reloadTls({ publicTls: undefined, runnerTls: renewed })).toBe(true);
        expect((await fetch(`${origin}/health`, { tls: { ca: fixture.ca } })).status).toBe(404);
      } finally {
        await paws.stop();
      }
    }, 60_000);

    test("certificate renewal works without a public dashboard", () => {
      const env = { ...local, PAWS_HOME: tempHome() };
      expect(validateTlsRenewal(env)).toEqual({ publicTls: undefined, runnerTls: tls });
      expect(() => validateTlsRenewal({ ...env, PAWS_RUNNER_CA_PATH: stranger.caPath })).toThrow(
        "not signed by the CA",
      );
      expect(() =>
        validateTlsRenewal({
          ...env,
          PAWS_RUNNER_ENROLLMENT_HOST: undefined,
          PAWS_RUNNER_ENROLLMENT_URL: undefined,
        }),
      ).toThrow("requires the public dashboard");
    });
  });

  test("a reload hands over valid pairs and keeps the current certificate otherwise", async () => {
    const current = createPublicTlsFixture(join(root, "reload-current"));
    const other = createPublicTlsFixture(join(root, "reload-other"));
    const env: Record<string, string | undefined> = {
      ...proxied,
      PAWS_HOME: tempHome(),
      PAWS_PUBLIC_TLS: undefined,
      PAWS_PUBLIC_URL: "https://localhost",
      PAWS_RUNNER_HOST: "127.0.0.1",
      PAWS_RUNNER_URL: "https://localhost:8788",
      PAWS_RUNNER_TLS_KEY_PATH: current.PAWS_TLS_KEY_PATH,
      PAWS_RUNNER_TLS_CERT_PATH: current.PAWS_TLS_CERT_PATH,
      ...current,
    };
    const reload = async () => {
      const seen: { pairs: unknown[]; rejected: string[] } = { pairs: [], rejected: [] };
      await reloadPublicTls(env, {
        reload: (pairs) => {
          seen.pairs.push(pairs);
        },
        rejected: (error) => seen.rejected.push((error as Error).message),
      });
      return seen;
    };
    const currentPair = loadPublicTls(current);
    expect(await reload()).toEqual({
      pairs: [{ publicTls: currentPair, runnerTls: currentPair }],
      rejected: [],
    });
    env.PAWS_TLS_CERT_PATH = other.PAWS_TLS_CERT_PATH;
    const broken = await reload();
    expect(broken.pairs).toHaveLength(0);
    expect(broken.rejected).toHaveLength(1);
    expect(broken.rejected[0]).toContain("Public TLS certificate and private key must be valid");
    env.PAWS_PUBLIC_URL = "https://paws.example";
    env.PAWS_TLS_CERT_PATH = current.PAWS_TLS_CERT_PATH;
    expect((await reload()).rejected).toEqual([
      "Public HTTPS certificate does not match its hostname.",
    ]);
    env.PAWS_PUBLIC_TLS = "proxy";
    env.PAWS_TLS_KEY_PATH = env.PAWS_TLS_CERT_PATH = undefined;
    expect(await reload()).toEqual({
      pairs: [{ publicTls: undefined, runnerTls: currentPair }],
      rejected: [],
    });
  });

  async function signInStarts(proxy: boolean, forwardedFor: string[]) {
    const pg = await pgliteDb();
    const tls: PublicTls | undefined = proxy
      ? undefined
      : loadPublicTls(createPublicTlsFixture(join(root, `limits-${forwardedFor.length}`)));
    let ready!: (access: WorkspaceAccess) => void;
    const server = startServer({
      hostname: "127.0.0.1",
      port: 0,
      webhooks: false,
      ...(tls ? { tls } : { proxy }),
      workspaceAccess: new Promise<WorkspaceAccess>((resolve) => (ready = resolve)),
    });
    const origin = `https://127.0.0.1:${server.port}`;
    const access = createWorkspaceAccess(
      withLinearSignIn({
        store: postgresDb(pg),
        publicUrl: origin,
        clientId: "fixture-client",
        installedOrganization: { id: "org", name: "Workspace" },
        memberships: {
          async installation() {
            return { id: "org", name: "Workspace" };
          },
          async member(): Promise<never> {
            throw new Error("Unexpected membership read");
          },
        },
        log() {},
      }),
    );
    ready(access);
    try {
      const statuses: number[] = [];
      for (const header of forwardedFor) {
        const response = await fetch(
          `${tls ? origin : `http://127.0.0.1:${server.port}`}/auth/linear`,
          {
            redirect: "manual",
            headers: { "x-forwarded-for": header },
            ...(tls ? { tls: { ca: tls.cert } } : {}),
          },
        );
        statuses.push(response.status);
      }
      return statuses;
    } finally {
      access.stop();
      await server.stop(true);
      await pg.$client.close();
    }
  }

  const spoofed = [
    ...Array.from({ length: 10 }, (_, attempt) => `198.51.100.${attempt}, 192.0.2.1`),
    "203.0.113.9, 192.0.2.1",
    "192.0.2.1, 192.0.2.2",
  ];

  test("sign-in limits key on the last X-Forwarded-For entry only in proxy mode", async () => {
    expect(await signInStarts(true, spoofed)).toEqual([...Array(10).fill(303), 429, 303]);
    expect(await signInStarts(false, spoofed)).toEqual([...Array(10).fill(303), 429, 429]);
  });
});
