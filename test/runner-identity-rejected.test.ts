import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSecretFile, writeSecretFile } from "../src/credentials";
import { openRunnerDaemon } from "../src/runner-daemon";
import { workspaceTokenHash } from "../src/workspace";
import { SERVER_TLS } from "./fixtures/server-tls";
import { runnerToken, serveRunners } from "./runner-address";
import { waitFor } from "./wait-for";

const TOKEN = "n".repeat(43);
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function paws() {
  const base = mkdtempSync(join(tmpdir(), "paws-identity-rejected-"));
  const root = join(base, "daemon");
  const p = {
    root,
    active: new Set<string>(),
    tokens: [] as string[],
    probes: [] as string[],
    beats: 0,
    hold: false,
    held: 0,
    lines: [] as string[],
    offset: 0,
    probeStatus: 200,
    observed: [] as string[],
  };
  const address = await serveRunners({
    authorize: async (tokenHash) => (p.active.has(tokenHash) ? { id: "runner" } : null),
    observe: (labels) => p.observed.push(`${labels.method} ${labels.route} ${labels.status_class}`),
    async enroll(request) {
      const body = (await request.json()) as { token: string };
      p.tokens.push(body.token);
      const token = runnerToken("abc"[p.tokens.length - 1]);
      p.active.add(workspaceTokenHash(token));
      return Response.json({
        runnerId: `runner-${p.tokens.length}`,
        workspaceId: "workspace",
        status: "approved",
        runnerToken: token,
      });
    },
    async route(request) {
      const path = new URL(request.url).pathname;
      if (path === "/v1/identity") {
        p.probes.push(request.method);
        return Response.json({}, { status: p.probeStatus });
      }
      if (path === "/v1/heartbeat") return (p.beats++, Response.json({ leases: [], fenced: [] }));
      if (p.hold) {
        p.held++;
        return new Promise<Response>(() => {});
      }
      return Response.json({ commands: [] });
    },
  });
  const controlPlaneUrl = address.origin;
  const open = () =>
    openRunnerDaemon({
      root,
      controlPlaneUrl,
      serverCa: SERVER_TLS.cert,
      now: () => Date.now() + p.offset,
      log: (line) => p.lines.push(line),
    });
  const daemon = open();
  stops.push(async () => {
    daemon.close();
    await address.stop();
    rmSync(base, { recursive: true, force: true });
  });
  await daemon.enroll("host", "f".repeat(43));
  const state = () => readFileSync(join(root, "identity", "state.json"), "utf8");
  const token = () => readSecretFile(join(root, "token"));
  const refusal = () => daemon.heartbeat().catch((caught) => caught);
  const refused = () => p.observed.filter((line) => line.endsWith("4xx")).length;
  return { p, address, daemon, open, state, token, refusal, refused, controlPlaneUrl };
}

test("enroll forgets a refused token and joins with the code", async () => {
  const { p, daemon, state, token } = await paws();
  expect(token()).toBe(runnerToken("a"));
  const commands = new Database(join(p.root, "commands.db"));
  commands.run("INSERT INTO command_receipt (id, expires_at) VALUES ('old', 1)");
  p.active.clear();
  expect(await daemon.enroll("host", TOKEN)).toMatchObject({ runnerId: "runner-2" });
  expect(p.tokens.at(-1)).toBe(TOKEN);
  expect(token()).toBe(runnerToken("b"));
  expect(state()).not.toContain(runnerToken("b"));
  expect(commands.query("SELECT id FROM command_receipt").all()).toEqual([]);
  commands.close();
}, 30_000);

test("enroll with an accepted token changes nothing and leaves the code unused", async () => {
  const { p, daemon, state, token } = await paws();
  const before = [state(), token()];
  expect(await daemon.enroll("host", TOKEN)).toMatchObject({ runnerId: "runner-1" });
  expect([p.tokens.length, p.probes, p.beats]).toEqual([1, ["GET"], 0]);
  expect([state(), token()]).toEqual(before);
}, 30_000);

test("enroll keeps the token on another answer from Paws or without a code", async () => {
  const { p, daemon, token } = await paws();
  for (const status of [503, 403]) {
    p.probeStatus = status;
    expect(await daemon.enroll("host", TOKEN)).toMatchObject({ runnerId: "runner-1" });
  }
  p.active.clear();
  expect(await daemon.enroll("host", "")).toMatchObject({ runnerId: "runner-1" });
  expect([p.tokens.length, token()]).toEqual([1, runnerToken("a")]);
}, 30_000);

test("a runner that joined with a certificate counts as not joined and joins again", async () => {
  const { p, daemon, open, token } = await paws();
  daemon.close();
  rmSync(join(p.root, "token"));
  const old = { runnerId: "runner-1", workspaceId: "workspace", certificate: "pem" };
  writeSecretFile(join(p.root, "identity", "state.json"), JSON.stringify(old));
  writeFileSync(join(p.root, "identity", "runner-key.pem"), "old key");
  const again = open();
  stops.push(async () => again.close());
  expect(again.status()).toEqual({ phase: "unpaired" });
  expect(await again.enroll("host", TOKEN)).toMatchObject({ runnerId: "runner-2" });
  expect(token()).toBe(runnerToken("b"));
  expect(existsSync(join(p.root, "identity", "runner-key.pem"))).toBe(false);
}, 30_000);

test("a runner that slept for two days works on with the same token", async () => {
  const { p, daemon } = await paws();
  await daemon.heartbeat();
  p.offset = 2 * 24 * 60 * 60_000;
  await daemon.heartbeat();
  expect((await daemon.pollCommands()).commands).toEqual([]);
  expect([p.tokens.length, p.beats]).toEqual([1, 2]);
  expect(daemon.status()).toMatchObject({ phase: "paired", runnerId: "runner-1" });
}, 30_000);

test("a refused daemon logs once and waits 60 s between attempts", async () => {
  const { p, daemon, refusal, refused, controlPlaneUrl } = await paws();
  p.active.clear();
  for (let i = 0; i < 5; i++) expect((await refusal()).status).toBe(403);
  expect(refused()).toBe(1);
  p.offset = 59_000;
  await refusal();
  expect(refused()).toBe(1);
  p.offset = 60_000;
  expect(daemon.identityRetryIn()).toBe(0);
  for (let i = 0; i < 3; i++) await refusal();
  expect(refused()).toBe(2);
  expect(p.lines).toEqual([
    `This runner's identity is no longer known to ${controlPlaneUrl}. Add it again from Runners and run the command there.`,
  ]);
}, 30_000);

test("a revoked daemon backs off after its open request was fenced", async () => {
  const { p, address, daemon, refusal, refused } = await paws();
  p.hold = true;
  const waiting = daemon.pollCommands().catch((caught) => caught);
  await waitFor(() => p.held === 1);
  p.active.clear();
  address.disconnect("runner");
  expect((await waiting).reason).toContain("fenced");
  for (let i = 0; i < 3; i++) expect((await refusal()).reason).toContain("fenced");
  expect([refused(), p.lines.length]).toEqual([1, 1]);
}, 30_000);

test("a refused daemon notices the identity enroll wrote", async () => {
  const { p, daemon, open, refusal } = await paws();
  p.active.clear();
  await refusal();
  expect(daemon.identityReplaced()).toBe(false);
  const enrolling = open();
  await enrolling.enroll("host", TOKEN);
  enrolling.close();
  expect(daemon.identityReplaced()).toBe(true);
}, 30_000);
