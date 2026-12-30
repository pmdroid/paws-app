import { expect, test } from "bun:test";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deploymentSettings, pendingLink, startFirstRun } from "../src/first-run";
import { tempHome } from "./helpers";

function fresh() {
  const p = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = String(p.port);
  void p.stop(true);
  return { PAWS_HOME: tempHome(), PAWS_PORT: port };
}

function client(url: string) {
  const [base, capability] = url.split("#");
  const origin = new URL(url).origin;
  let cookie = "",
    csrf = "";
  function send(path: string, body?: unknown, extra: Record<string, string> = {}) {
    return fetch(base + "/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        origin,
        "sec-fetch-site": "same-origin",
        "x-paws-csrf": csrf,
        cookie,
        "content-type": "application/json",
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  async function connect() {
    const response = await send("exchange", { capability });
    expect(response.status).toBe(200);
    cookie = response.headers.get("set-cookie")!.split(";")[0]!;
    const status = (await (await send("status")).json()) as { csrf: string };
    csrf = status.csrf;
  }
  return { connect, send, capability, origin };
}

test("first run is private, single use, revision guarded and idempotent across handoff", async () => {
  const source = fresh();
  const setup = startFirstRun(source, "both");
  try {
    expect(pendingLink(source.PAWS_HOME)).toBe(setup.url);
    const { connect, send, capability, origin } = client(setup.url);
    expect((await fetch(origin + "/api/auth/session")).ok).toBe(false);
    expect((await send("status")).status).toBe(403);
    await connect();
    expect(pendingLink(source.PAWS_HOME)).toBeNull();
    expect((await send("exchange", { capability })).status).toBe(403);
    const input = {
      settings: { access: "local", preset: "tracker" },
      expectedRevision: 1,
    } as const;
    expect((await send("validate", input, { "x-paws-csrf": "invalid" })).status).toBe(403);
    expect((await send("validate", input, { origin: "https://example.org" })).status).toBe(403);
    expect((await send("validate", input, { "x-forwarded-for": "127.0.0.1" })).status).toBe(403);
    expect(
      (await send("validate", { ...input, settings: { ...input.settings, path: "other" } })).status,
    ).toBe(400);
    const { revision, operationId } = (await (await send("validate", input)).json()) as {
      revision: number;
      operationId: string;
    };
    expect((await send("validate", input)).status).toBe(409);
    const confirm = { expectedRevision: revision, operationId };
    expect((await send("apply", confirm)).status).toBe(202);
    expect((await send("apply", confirm)).status).toBe(202);
    expect((await setup.approved).settings).toEqual(input.settings);
    expect(statSync(join(source.PAWS_HOME, "first-run.json")).mode & 0o777).toBe(0o600);
    expect(deploymentSettings(source).PAWS_SIGN_IN).toBe("local");
    expect(() => startFirstRun(source, "both")).toThrow("already exists");
    setup.ready("http://127.0.0.1:8787/dashboard");
    expect(await (await send("operations/" + operationId)).json()).toMatchObject({
      phase: "applied",
    });
  } finally {
    setup.stop();
  }
});

test("team handoff requires proof through the selected proxy", async () => {
  const source = fresh();
  const setup = startFirstRun(source, "team");
  try {
    const { connect, send, origin } = client(setup.url);
    await connect();
    const input = {
      expectedRevision: 1,
      settings: { access: "team", preset: "host", origin: "https://paws.example.com" },
    };
    const { revision, operationId } = (await (await send("validate", input)).json()) as {
      revision: number;
      operationId: string;
    };
    const confirm = { expectedRevision: revision, operationId };
    expect((await send("apply", confirm)).status).toBe(400);
    const challenge = await fetch(
      "http://127.0.0.1:" + source.PAWS_PORT + "/.well-known/paws-setup",
      { headers: { origin, host: "paws.example.com" } },
    );
    expect(challenge.status).toBe(200);
    expect((await send("apply", { ...confirm, proof: await challenge.text() })).status).toBe(202);
    expect(deploymentSettings(source)).toMatchObject({
      PAWS_PUBLIC_DASHBOARD: "1",
      PAWS_SIGN_IN: "github",
      PAWS_PUBLIC_TLS: "proxy",
      PAWS_PUBLIC_URL: input.settings.origin,
    });
    expect(
      deploymentSettings({ ...source, PAWS_PUBLIC_URL: "https://managed.example.com" })
        .PAWS_PUBLIC_URL,
    ).toBe("https://managed.example.com");
  } finally {
    setup.stop();
  }
});

test("configured, unreadable, existing and expired installations never authorize a new claim", async () => {
  const source = fresh();
  expect(() => startFirstRun({ ...source, PAWS_DATABASE_URL: "example" }, "both")).toThrow(
    "unconfigured",
  );
  let now = Date.now();
  const setup = startFirstRun(source, "both", () => now);
  try {
    const { send, capability } = client(setup.url);
    now += 16 * 60000;
    expect((await send("exchange", { capability })).status).toBe(403);
  } finally {
    setup.stop();
  }
  mkdirSync(join(source.PAWS_HOME, "pglite"));
  expect(() => startFirstRun(source, "both")).toThrow("already exists");
  writeFileSync(join(source.PAWS_HOME, "first-run.json"), "unreadable");
  expect(() => deploymentSettings(source)).toThrow("cannot read");
});
