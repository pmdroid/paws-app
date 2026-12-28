import { listeners, guestConnection } from "./boat-bridge";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import {
  BOAT_ENDPOINT,
  createBoat,
  createBoatVmPlugin,
} from "../../../packages/plugin-boat/src/plugin";
import {
  createIssueVmDrivers,
  createIssueVmSweep,
  ISSUE_VM_SLEEP_CHECK,
  type IssueVmDrivers,
} from "../../../src/issue-vm";
import { issueVmByIdSteps, runnerStandingSteps, issueVmAwakeIntervalsSteps } from "../../../src/db";
import { type RunnerBootstrap, ProvisioningError } from "../../../src/provisioning";
import { chooseAgent } from "../../../test/choose-fixture-agent";
import type { openPaws, machineEnv } from "../../../test/proofs/fixtures/standalone-paws";
import { command } from "./kvm";
import { guestBubblewrap } from "./programs";

type Input = {
  app: Awaited<ReturnType<typeof openPaws>>;
  machine: ReturnType<typeof machineEnv>;
  root: string;
  evidence: string;
  drivers: IssueVmDrivers;
  relay: { node: string; url: string; token: string };
  boatKey: string;
  nativeFetch: typeof fetch;
};

export async function boatArchive(root: string) {
  const stage = join(root, "bundle");
  mkdirSync(stage);
  for (const [source, dest] of [
    [join(import.meta.dir, "kvm-runner.ts"), "runner.js"],
    [join(import.meta.dir, "boat-sleep.ts"), "sleep.js"],
    ["src/acp/ask-team-mcp.ts", "ask-team-mcp.ts"],
    ["src/process/process-anchor.ts", "process-anchor.ts"],
  ] as const) {
    const build = await Bun.build({ entrypoints: [source], target: "bun" });
    assert(build.success, String(build.logs));
    await Bun.write(join(stage, dest), build.outputs[0]!);
  }
  copyFileSync("package.json", join(stage, "package.json"));
  for (const program of ["claude-program", "codex-program"]) {
    mkdirSync(join(stage, program));
    for (const file of ["package.json", "bun.lock"])
      copyFileSync(join(root, program, file), join(stage, program, file));
  }

  const archive = join(root, "paws.tar.gz");
  execFileSync("tar", ["--mode=u=rwX,go=rX", "-czf", archive, "-C", stage, "."]);
  return archive;
}

export async function boatFlow({
  app,
  root,
  evidence,
  machine,
  drivers,
  relay,
  boatKey,
  nativeFetch,
}: Input) {
  const {
    send,
    session,
    paws: { store },
  } = app;
  await chooseAgent(store, session.workspaceId, session.userId);
  const accounts = "/api/runners/agent-accounts";
  const a = await send(accounts, { agent: "claude", label: "Claude" });
  await send(accounts + "/" + a.id + "/token", { token: "sk-ant-oat01-local" }, "PUT");
  await send("/api/settings/issue-vm/grants", {
    memberUserId: session.userId,
    limit: 1,
    endsAt: Date.now() + 3600000,
  });
  const label = z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .parse(process.env.PAWS_VERIFY_BOAT_LABEL);
  let name = "",
    sandbox = "",
    vm = "",
    runnerId = "";
  let failed: string | undefined;
  const stages: string[] = [];
  const note = (phase: string) => {
    stages.push(phase);
    console.log("Boat", phase);
    writeFileSync(
      join(evidence, "boat.tmp"),
      JSON.stringify({ label, name, sandbox, vm, runnerId, stages }, null, 2),
    );
    renameSync(join(evidence, "boat.tmp"), join(evidence, "boat.json"));
  };
  const headers = { Authorization: "Bearer " + boatKey, "X-Boat-Org": "personal" };
  const get = async (path: string) => {
    const res = await nativeFetch(BOAT_ENDPOINT + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    assert(res.ok, "Boat read failed " + res.status);
    return res.json();
  };
  const inventory = async () => {
    const list = z
      .object({
        sandboxes: z.array(
          z.object({ id: z.string(), name: z.string(), labels: z.record(z.string(), z.string()) }),
        ),
        pageInfo: z.object({ hasMore: z.boolean() }),
      })
      .parse(await get("/sandboxes?limit=2" + (name ? "&name=" + name : "")));
    assert(list.pageInfo.hasMore === false && list.sandboxes.length <= 1);
    const item = list.sandboxes[0];
    if (!item) return false;
    assert(
      name &&
        item.name === name &&
        item.labels["paws-proof"] === label &&
        /^bx_[a-zA-Z0-9]+$/.test(item.id),
    );
    assert(!sandbox || sandbox === item.id);
    sandbox = item.id;
    return true;
  };
  const until = async <T>(what: string, check: () => Promise<T>, seconds = 60) => {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      if (failed) throw Error(failed);
      const result = await check();
      if (result) return result;
      assert(Date.now() < end, "Timed out during " + what);
      await wait(1000);
    }
  };
  note("preflight");
  const limits = z
    .object({
      canStart: z.boolean(),
      subscriptionRemainingSeconds: z.number(),
      starts: z.object({
        minute: z.object({ remaining: z.number() }),
        hour: z.object({ remaining: z.number() }),
        day: z.object({ remaining: z.number() }),
      }),
      features: z.array(z.object({ key: z.string(), available: z.boolean() })),
    })
    .parse(await get("/limits?include=features"));
  assert(limits.canStart && limits.subscriptionRemainingSeconds >= 1800);
  for (const unit of ["minute", "hour", "day"] as const)
    assert(limits.starts[unit]!.remaining >= 2);
  assert(
    limits.features.some(
      (f: { key: string; available: boolean }) => f.key === "networkControls" && f.available,
    ),
  );
  assert(!(await inventory()), "Use an empty test wallet");

  const ports = [
    machine.PAWS_RUNNER_PORT,
    machine.PAWS_RUNNER_ENROLLMENT_PORT,
    new URL(relay.url).port,
  ].map(Number);
  let cloud: Bun.Subprocess | undefined;
  let address = "";
  const archive = await boatArchive(root);
  note("bundle ready");
  const bridge = listeners(ports);
  let resumed = false;
  const client = createBoat({
    readToken: () => boatKey,
    lookup: (wanted) => (wanted === name ? sandbox : null),
    fetch: async (url, init) => {
      assert(url.startsWith(BOAT_ENDPOINT + "/"));
      const path = url.slice(BOAT_ENDPOINT.length);
      const sendHeaders = new Headers(init.headers);
      sendHeaders.set("X-Boat-Org", "personal");
      let body = init.body;
      if (path === "/sandboxes" && init.method === "POST") {
        const data = JSON.parse(String(body));
        assert(
          !name && data.type === "small" && !data.from && /^paws-[a-z0-9]{26}$/.test(data.name),
        );
        assert.deepEqual(data.network, { inbound: "boat-only", inboundAllow: [] });
        name = data.name;
        vm = name.slice(5).toUpperCase();
        note("create");
        body = JSON.stringify({
          ...data,
          org: "personal",
          noEnv: true,
          ttlSeconds: 900,
          labels: { "paws-proof": label },
        });
      } else if (init.method !== "GET") {
        assert(sandbox && path.split("/")[2] === sandbox && (await inventory()));
        if (path.endsWith("/resume")) {
          assert(!resumed);
          resumed = true;
          body = JSON.stringify({ type: "small", ttlSeconds: 900 });
          note("resume");
        }
        if (path.endsWith("/stop")) note("stop");
        if (init.method === "DELETE") note("delete");
      }
      const response = await nativeFetch(url, {
        ...init,
        body,
        headers: sendHeaders,
        redirect: "error",
      });
      if (!response.ok)
        note("HTTP " + response.status + " " + init.method + " " + path.split("?")[0]);
      if (path === "/sandboxes" && response.ok) {
        const created = z
          .object({ sandbox: z.object({ id: z.string() }) })
          .parse(await response.clone().json()).sandbox;
        assert((await inventory()) && created.id === sandbox);
        note("owned");
      }
      return response;
    },
  });
  const plugin = createBoatVmPlugin(
    client,
    (e) => e instanceof ProvisioningError && e.code === "missing",
  );
  async function exec(cmd: string, timeoutMs = 30000) {
    const r = await client.execVm(name, cmd, { timeoutMs });
    if (r.exitCode !== 0) {
      const step = stages.at(-1);
      const reason = [
        "permission denied",
        "not found",
        "No such file",
        "Operation not permitted",
        "failed",
        "timed out",
        "EACCES",
        "error:",
      ].find((x) => (r.stderr + r.stdout).toLowerCase().includes(x.toLowerCase()));
      throw Error("Guest command failed at " + step + " " + r.exitCode + " " + (reason ?? ""));
    }
    return r.stdout;
  }
  async function upload() {
    assert(await inventory());
    const data = readFileSync(archive);
    const target = "/tmp/paws.tar.gz";
    const hash = new Bun.CryptoHasher("sha256").update(data).digest("hex");
    const folder = (await exec("umask 077; mktemp -d /tmp/paws.XXXXXXXX")).trim();
    assert(/^\/tmp\/paws\.[a-zA-Z0-9]+$/.test(folder));
    const step = 256 * 1024;
    for (let offset = 0; offset < data.length; offset += step) {
      const part = folder + "/" + String(offset).padStart(10, "0");
      const content = data.subarray(offset, offset + step).toString("base64");
      const response = await nativeFetch(BOAT_ENDPOINT + "/sandboxes/" + sandbox + "/files", {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ path: part, encoding: "base64", content }),
        signal: AbortSignal.timeout(25000),
      });
      await response.body?.cancel();
      if (!response.ok) {
        note("file API " + response.status);
        throw Error("Boat file upload failed");
      }
    }
    await exec(
      "set -eu; umask 077; cat " +
        folder +
        "/* > " +
        target +
        "; echo '" +
        hash +
        "  " +
        target +
        "' | sha256sum -c -; rm " +
        folder +
        "/*; rmdir " +
        folder,
    );
  }
  const events = async () => {
    const text = await exec("sudo cat /var/lib/verification/events 2>/dev/null || true");
    return text
      .split("\n")
      .filter((s) => s.startsWith("PAWS_F57 "))
      .map((s) => JSON.parse(s.slice(9)));
  };
  let proof: Awaited<ReturnType<typeof events>> = [];
  const sleep = plugin.adapter.exec;
  plugin.adapter.exec = async (wanted, cmd, opts) => {
    if (cmd !== ISSUE_VM_SLEEP_CHECK) return sleep(wanted, cmd, opts);
    proof = await events();
    return sleep(
      wanted,
      "sudo -u nobody /opt/verification/bun --no-env-file /opt/verification/sleep.js",
      opts,
    );
  };
  const impossible = async (): Promise<never> => {
    throw Error("Unexpected bootstrap operation");
  };
  const bootstrap: RunnerBootstrap = {
    installKey: "paws-f57",
    async startInstall() {
      note("upload");
      await upload();
      note("unpack");
      await exec(
        "set -eu; sudo mkdir /opt/verification /var/lib/verification; sudo chown nobody /var/lib/verification; cd /opt/verification; sudo tar --no-same-owner --same-permissions -xzf /tmp/paws.tar.gz; sudo -u nobody test -r /opt/verification/runner.js",
      );
      note("runtimes");
      await exec(readFileSync(join(import.meta.dir, "boat-runtime.sh"), "utf8"), 150000);
      for (const agent of ["claude", "codex"]) {
        note("install " + agent);
        await exec(
          "cd /opt/verification/" +
            agent +
            "-program && sudo ../bun install --frozen-lockfile --ignore-scripts --linker=hoisted",
          150000,
        );
      }
      note("verify programs");
      await exec(
        "set -eu; sudo -u nobody test -r /opt/verification/claude-program/node_modules/.bin/claude-agent-acp; sudo -u nobody test -r /opt/verification/codex-program/node_modules/.bin/codex; test -x " +
          guestBubblewrap +
          "; command -v git; command -v python3; sudo -u nobody " +
          guestBubblewrap +
          " --unshare-pid --ro-bind / / -- /bin/true",
      );
      await until(
        "bridge visibility in guest",
        async () =>
          (
            await exec("curl -s -m 5 -o /dev/null -w '%{http_code}' " + address + "/health || true")
          ).trim() === "403",
        100,
      );
      note("installed");
      return "succeeded";
    },
    installStatus: impossible,
    installFailure: async () => null,
    async stageToken(_, token) {
      const file = join(root, "enrollment.json");
      const paws = {
        controlPlaneUrl: machine.PAWS_RUNNER_ENROLLMENT_URL,
        runnerApiUrl: machine.PAWS_RUNNER_URL,
        serverCa: readFileSync(machine.PAWS_RUNNER_CA_PATH, "utf8"),
      };
      writeFileSync(
        file,
        JSON.stringify({
          boat: true,
          bridge: { origin: address.replace("https:", "wss:"), token: bridge.token },
          id: vm,
          paws,
          token,
          relayToken: relay.token,
          relayUrl: relay.url,
          steps: [],
        }),
        { flag: "wx", mode: 0o600 },
      );
      const cert = join(root, "guest.pem");
      const publicCert = await exec(
        "sudo install -m600 /dev/null /run/proof.json && sudo openssl req -new -newkey rsa:3072 -nodes -x509 -days 1 -subj /CN=proof -keyout /run/proof.key 2>/dev/null",
      );
      assert(publicCert.startsWith("-----BEGIN CERTIFICATE-----"));
      writeFileSync(cert, publicCert);
      const envelope = execFileSync("openssl", [
        "cms",
        "-encrypt",
        "-binary",
        "-aes-256-cbc",
        "-outform",
        "DER",
        "-in",
        file,
        cert,
      ]).toString("base64");
      await exec(
        "set -e; printf %s " +
          envelope +
          " | base64 -d | sudo openssl cms -decrypt -binary -inform DER -inkey /run/proof.key -out /run/proof.json; sudo install -m600 -o nobody /run/proof.json /run/verification.json; sudo rm /run/proof.json /run/proof.key",
      );
      note("staged");
    },
    joinNetwork: async () => "skipped",
    async enroll() {
      note("enroll");
      await exec(
        "sudo systemd-run --unit=paws-proof --uid=nobody --working-directory=/opt/verification --setenv=HOME=/var/lib/verification --setenv=PATH=/opt/verification:/usr/bin:/bin --setenv=GIT_AUTHOR_NAME=Verification --setenv=GIT_COMMITTER_NAME=Verification --setenv=GIT_AUTHOR_EMAIL=test@example.invalid --setenv=GIT_COMMITTER_EMAIL=test@example.invalid /opt/verification/bun --no-env-file runner.js",
      );
      runnerId = await until("guest enrollment", async () => {
        const rows = await events();
        const failure = rows.find((e) => e.failure);
        if (failure)
          throw Error(
            "Guest reported failure " + String(failure.failure).match(/runner.js:\d+:\d+/)?.[0],
          );
        return rows.find((e) => e.runnerId)?.runnerId as string | undefined;
      });
      note("runner enrolled");
      return { runnerId, workspaceId: session.workspaceId };
    },
    async startRunner() {
      await exec("systemctl is-active paws-proof");
    },
    resetIdentity: impossible,
    installAgents: impossible,
    sealImage: impossible,
    checkImage: impossible,
  };
  const driver = createIssueVmDrivers(store, undefined, {
    preparedVms: [plugin],
    remoteVms: [],
    readToken: () => boatKey,
    bootstrap: async () => bootstrap,
  }).boat!;
  drivers.boat = {
    ...driver,
    async create(id, call) {
      try {
        return await driver.create(id, call);
      } catch (e) {
        if (
          e instanceof Error &&
          /^(Guest command failed at|Boat file upload|Guest reported failure|Timed out during guest enrollment)/.test(
            e.message,
          )
        )
          note(e.message.slice(0, 112));
        failed = "Boat create failed during " + stages.at(-1);
        note(failed);
        throw e;
      }
    },
  };
  async function finish(itemId: string, head: string) {
    const row = () => store.run((q) => issueVmByIdSteps(q, vm));
    const asleep = await until(
      "Boat sleep",
      async () => {
        const r = await row();
        if (r?.state === "asleep") return r;
      },
      120,
    );
    assert(asleep.itemId === itemId && asleep.runnerId === runnerId && asleep.provider === "boat");
    const boot = z.string().uuid().parse(proof[0]?.boot);
    assert(
      proof[0]?.id === vm &&
        boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    );
    const commands = proof.filter((e) => e.type).map((e) => command.parse(e));
    assert.deepEqual(
      commands.map((c) => c.type),
      ["run", "checks", "review"],
    );
    assert(
      commands.every(
        (c) => c.runnerId === runnerId && c.itemId === itemId && c.runId === commands[0]!.runId,
      ),
    );
    assert.equal(commands[0]!.repository.baseSha, head);
    assert(proof.some((e) => e.readFix === true));
    const sweep = createIssueVmSweep(store, { drivers, now: () => asleep.stateAt + 3600001 });
    try {
      await sweep();
    } finally {
      await sweep.stop();
    }
    assert.equal((await row())?.state, "deleted");
    assert((await store.run((q) => runnerStandingSteps(q, runnerId)))?.revokedAt);
    const intervals = await store.run((q) =>
      issueVmAwakeIntervalsSteps(q, {
        workspaceId: session.workspaceId,
        from: 0,
        to: Date.now() + 1,
      }),
    );
    assert(intervals.length && intervals.every((i) => i.provider === "boat" && i.endedAt));
    note("deleted by Paws");
    return { id: vm, runnerId, boot, sandbox, commands, intervals, runnerRevoked: true };
  }
  async function stopBridge() {
    if (cloud) {
      cloud.kill("SIGKILL");
      await cloud.exited;
    }
    await bridge.close();
  }
  try {
    const bin = process.env.PAWS_CLOUDFLARED;
    assert(bin);
    const proc = Bun.spawn(
      [
        "/usr/bin/setpriv",
        "--pdeathsig",
        "KILL",
        bin,
        "tunnel",
        "--no-autoupdate",
        "--protocol",
        "http2",
        "--url",
        bridge.origin,
      ],
      { env: { HOME: root, PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "pipe" },
    );
    cloud = proc;
    void (async () => {
      let log = "";
      for await (const data of proc.stderr) {
        log = (log + new TextDecoder().decode(data)).slice(-4096);
        const match = log.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (match && !address) {
          address = match[0];
          note("bridge allocated");
        }
        if (log.includes("Registered tunnel connection") && !stages.includes("bridge online"))
          note("bridge online");
      }
    })();
    await until(
      "authenticated bridge",
      async () => {
        assert(proc.exitCode === null, "Temporary bridge stopped");
        if (!address) return false;
        const response = await nativeFetch(address + "/health", {
          redirect: "error",
          signal: AbortSignal.timeout(5000),
        }).catch((error: { code?: string }) => {
          const issue = [
            "ENOTFOUND",
            "EAI_AGAIN",
            "ECONNREFUSED",
            "ECONNRESET",
            "DNSLookupFailed",
          ].includes(error.code ?? "")
            ? error.code
            : "other";
          if (!stages.includes("probe " + issue)) note("probe " + issue);
          return null;
        });
        if (response && !stages.includes("probe " + response.status))
          note("probe " + response.status);
        return response?.status === 403 && response.headers.get("x-paws-proof") === "denied";
      },
      120,
    );
    const probe = await guestConnection(
      { origin: address.replace("https:", "wss:"), token: bridge.token },
      Number(new URL(relay.url).port),
      0,
    );
    try {
      const target = probe.address();
      assert(target && typeof target !== "string");
      const response = await nativeFetch("http://127.0.0.1:" + target.port + "/v1/messages", {
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 403);
    } finally {
      probe.close();
    }
    note("bridge ready");
  } catch (error) {
    await stopBridge();
    throw error;
  }
  return {
    ran: [] as never[],
    failures: [] as string[],
    read() {
      if (failed) throw Error(failed);
    },
    finish,
    async stop() {
      await stopBridge();
      if (!name) return;
      if (await inventory()) {
        note("emergency cleanup");
        await client.deleteVm(name);
      }
      failed = undefined;
      await until("deletion", async () => !(await inventory()), 45);
      if (sandbox)
        assert.equal(
          (
            await nativeFetch(BOAT_ENDPOINT + "/sandboxes/" + sandbox, {
              headers,
              redirect: "error",
              signal: AbortSignal.timeout(10000),
            })
          ).status,
          404,
        );
      note("cleanup verified");
    },
  };
}
