import { openStoreWithAgents } from "../agent-facts";
import assert from "node:assert/strict";
import { S3Client } from "bun";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { pawsPaths } from "../../src/config";
import { migratedHome } from "../helpers";
import { secretRowsSteps } from "../../src/db";
import { startPaws } from "../../src/index";
import { createFakeRunnerTranscriptObjects } from "../../src/runner-transcripts";
import { probeRunnerTranscripts } from "./runner-transcripts";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  configureRunnerTranscriptStorage,
  loadRunnerTranscriptObjects,
  loadRunnerTranscriptS3,
} from "../../src/runner-transcript-config";

type Observe = (name: string, passed: boolean, observed: unknown) => void;
const config = {
  bucket: "fixture-transcripts",
  endpoint: "https://objects.example.invalid",
  region: "explicit-region",
  accessKeyId: "explicit-fixture-key",
  secretAccessKey: "explicit-fixture-secret",
};

async function cli(root: string, text: string, target = join(root, "home"), args = ["configure"]) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "src/index.ts", "runner-storage", ...args],
    {
      cwd: new URL("../..", import.meta.url).pathname,
      env: { PATH: process.env.PATH, HOME: root, PAWS_HOME: target },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  child.stdin.write(text);
  child.stdin.end();
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  for (const value of [config.accessKeyId, config.secretAccessKey])
    assert(!`${output}${error}`.includes(value));
  return { code, output, error };
}

export async function probeRunnerTranscriptStorage(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = await migratedHome(join(root, "home"));
  const created = await cli(root, JSON.stringify(config));
  assert.equal(created.code, 0, created.error);
  assert.equal(created.output.trim(), "Runner transcript storage configured.");
  const path = join(home, "secrets", "runner-transcript-storage.json");
  assert(!existsSync(path));
  const database = await openStoreWithAgents({ url: null, pgliteDir: pawsPaths(home).pgliteDir });
  const rows = await database.store.run(secretRowsSteps).finally(() => database.close());
  const row = rows.find((entry) => entry.name === "runner-transcript-storage.json");
  assert(row?.ciphertext.startsWith("paws-envelope-v1\n"));
  assert(!row!.ciphertext.includes(config.secretAccessKey));
  configureRunnerTranscriptStorage(home, JSON.stringify(config));
  const bytes = readFileSync(path, "utf8");
  assert(bytes.startsWith("paws-envelope-v1\n"));
  assert(!bytes.includes(config.secretAccessKey));
  for (const file of [path, join(home, "secrets", ".envelope-key")])
    assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const directory of [home, join(home, "secrets")])
    assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(loadRunnerTranscriptS3(home)?.bucket, "fixture-transcripts");
  assert.equal(loadRunnerTranscriptS3(join(root, "unconfigured")), null);
  configureRunnerTranscriptStorage(home, JSON.stringify(config));
  assert.equal(readFileSync(path, "utf8"), bytes);
  observe(
    "normal CLI saves idempotent encrypted transcript configuration without credential output",
    true,
    { cliCode: created.code, modes: "0700/0600", encrypted: true, unchanged: true },
  );

  const invalid = [
    { ...config, extra: true },
    { ...config, endpoint: "http://objects.example.invalid" },
    {
      ...config,
      endpoint: Object.assign(new URL(config.endpoint), {
        username: "fixture",
        password: "fixture",
      }).href,
    },
    { ...config, endpoint: "https://objects.example.invalid?" },
    { ...config, endpoint: "https://objects.example.invalid#" },
    { ...config, sessionToken: "" },
    { ...config, secretAccessKey: "" },
    { ...config, bucket: "INVALID" },
    { ...config, region: "" },
  ];
  for (const value of invalid) {
    assert.throws(
      () => configureRunnerTranscriptStorage(home, JSON.stringify(value)),
      /configuration is missing or invalid/,
    );
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
  for (const text of ["{", "x".repeat(65_537)]) assert.equal((await cli(root, text)).code, 1);
  assert.equal(
    (await cli(root, JSON.stringify(config), home, ["configure", config.secretAccessKey])).code,
    1,
  );
  observe(
    "invalid storage schemas and oversized stdin fail without changing stored credentials",
    true,
    { rejectedSchemas: invalid.length, boundedStdin: true, cliArgumentsDenied: true },
  );

  const cases: [string, (directory: string) => void][] = [
    [
      "plaintext",
      (directory) =>
        writeFileSync(
          join(directory, "secrets", "runner-transcript-storage.json"),
          JSON.stringify(config),
        ),
    ],
    [
      "public-file",
      (directory) => chmodSync(join(directory, "secrets", "runner-transcript-storage.json"), 0o644),
    ],
    ["public-key", (directory) => chmodSync(join(directory, "secrets", ".envelope-key"), 0o644)],
    ["public-home", (directory) => chmodSync(directory, 0o755)],
    ["public-secrets", (directory) => chmodSync(join(directory, "secrets"), 0o755)],
    ["missing-key", (directory) => rmSync(join(directory, "secrets", ".envelope-key"))],
    [
      "invalid-key",
      (directory) => writeFileSync(join(directory, "secrets", ".envelope-key"), "wrong"),
    ],
    [
      "oversized-file",
      (directory) =>
        writeFileSync(
          join(directory, "secrets", "runner-transcript-storage.json"),
          "x".repeat(65_537),
        ),
    ],
    [
      "hardlink",
      (directory) =>
        linkSync(
          join(directory, "secrets", "runner-transcript-storage.json"),
          join(directory, "alias"),
        ),
    ],
    [
      "symlink-file",
      (directory) => {
        const file = join(directory, "secrets", "runner-transcript-storage.json");
        rmSync(file);
        symlinkSync(path, file);
      },
    ],
    [
      "symlink-key",
      (directory) => {
        const file = join(directory, "secrets", ".envelope-key");
        rmSync(file);
        symlinkSync(join(home, "secrets", ".envelope-key"), file);
      },
    ],
    [
      "fifo",
      (directory) => {
        const file = join(directory, "secrets", "runner-transcript-storage.json");
        rmSync(file);
        const child = Bun.spawnSync(["/usr/bin/mkfifo", "-m", "600", file]);
        assert.equal(child.exitCode, 0);
      },
    ],
    [
      "symlink-secrets",
      (directory) => {
        rmSync(join(directory, "secrets"), { recursive: true });
        symlinkSync(join(home, "secrets"), join(directory, "secrets"));
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    const target = join(root, name);
    cpSync(home, target, { recursive: true });
    mutate(target);
    const started = Date.now();
    assert.throws(() => loadRunnerTranscriptObjects(target), /configuration is missing or invalid/);
    assert(Date.now() - started < 1_000, name);
    assert.throws(
      () => configureRunnerTranscriptStorage(target, JSON.stringify(config)),
      /configuration is missing or invalid/,
    );
  }
  symlinkSync(home, join(root, "symlink-home"));
  assert.throws(() => loadRunnerTranscriptObjects(join(root, "symlink-home")));
  loadRunnerTranscriptObjects(join(root, "missing"));
  assert(!existsSync(join(root, "missing")));
  observe(
    "unsafe filesystem objects, plaintext and missing envelope keys fail closed without blocking",
    true,
    { rejectedFilesystemCases: cases.length + 1, fifoNonblocking: true, noImplicitCreation: true },
  );

  const names = [
    "S3_BUCKET",
    "S3_ENDPOINT",
    "S3_REGION",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "S3_SESSION_TOKEN",
    "AWS_BUCKET",
    "AWS_ENDPOINT",
    "AWS_REGION",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
  ];
  const previous = names.map((name) => process.env[name]);
  const file = S3Client.prototype.file;
  let signed: URL | undefined;
  try {
    for (const name of names) process.env[name] = "ambient-fixture";
    S3Client.prototype.file = function (key, ...args) {
      signed = new URL(this.presign(key));
      return Object.assign(file.call(this, key, ...args), { stream: () => new Blob([]).stream() });
    };
    await loadRunnerTranscriptObjects(home).read("proof.jsonl");
    assert(signed);
    assert.equal(signed.origin, config.endpoint);
    assert.equal(signed.pathname, "/fixture-transcripts/proof.jsonl");
    assert(signed.searchParams.get("X-Amz-Credential")!.startsWith(`${config.accessKeyId}/`));
    assert(signed.searchParams.get("X-Amz-Credential")!.includes(`/${config.region}/`));
    assert(!signed.searchParams.has("X-Amz-Security-Token"));
    configureRunnerTranscriptStorage(
      home,
      JSON.stringify({ ...config, sessionToken: "explicit-fixture-session" }),
    );
    await loadRunnerTranscriptObjects(home).read("proof.jsonl");
    assert.equal(signed.searchParams.get("X-Amz-Security-Token"), "explicit-fixture-session");
  } finally {
    S3Client.prototype.file = file;
    for (const [index, name] of names.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  }
  observe("actual Bun S3 presigning uses explicitly stored credentials and session token", true, {
    signer: "Bun.S3Client",
    explicitBucketEndpointRegion: true,
    absentSessionTokenNotSigned: true,
    explicitSessionTokenUsed: true,
    networkRequests: 0,
  });
}

export async function probeRunnerTranscriptStartup(root: string, observe: Observe) {
  const missing = join(root, "startup-missing");
  await assert.rejects(
    () => startPaws({ PAWS_HOME: missing, PAWS_PORT: "0", PAWS_EXECUTION: "remote" }),
    /Remote execution requires a runner address/,
  );
  assert(!existsSync(missing));
  const started = await startPaws({
    PAWS_HOME: join(root, "startup-control"),
    PAWS_PORT: "0",
  });
  try {
    await started.ready;
    assert.equal((await fetch(`http://127.0.0.1:${started.server.port}/health`)).status, 200);
  } finally {
    await started.stop();
  }
  await assert.rejects(
    () =>
      startPaws(
        {
          PAWS_HOME: join(root, "startup-injected"),
          PAWS_PORT: "0",
          PAWS_EXECUTION: "remote",
        },
        { runnerTranscriptObjects: createFakeRunnerTranscriptObjects() },
      ),
    /Remote execution requires a runner address/,
  );
  assert(!existsSync(join(root, "startup-injected")));
  observe(
    "remote runner prerequisites fail before opening files; startup without a runner answers health",
    true,
    { missingHomeUnchanged: true, health: 200, injectedRemotePrerequisitesRejected: true },
  );
}

export async function probeRunnerTranscriptAdapters(root: string, observe: Observe) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const home = join(root, "home");
  configureRunnerTranscriptStorage(home, JSON.stringify(config));
  const objects = new Map<string, Uint8Array>();
  const nativeFile = S3Client.prototype.file;
  let requests = 0;
  try {
    S3Client.prototype.file = function (key, ...args) {
      const objectSignature = new URL(this.presign(key));
      assert.equal(objectSignature.origin, config.endpoint);
      assert(
        objectSignature.searchParams.get("X-Amz-Credential")!.startsWith(`${config.accessKeyId}/`),
      );
      requests++;
      return Object.assign(nativeFile.call(this, key, ...args), {
        async write(payload: Uint8Array) {
          const value = new Uint8Array(payload);
          objects.set(key, value);
          return value.length;
        },
        stream() {
          const value = objects.get(key);
          if (!value) throw new Error("Fake object missing");
          return new Blob([value]).stream();
        },
      });
    };
    await probeRunnerTranscripts(
      join(root, "stored-transcripts"),
      (name, passed) => {
        assert(passed, name);
      },
      loadRunnerTranscriptObjects(home),
    );
    assert(requests > 0);
  } finally {
    S3Client.prototype.file = nativeFile;
  }
  observe(
    "configured real Bun S3 adapter preserves full scoped transcript through explicit fake object storage",
    true,
    { requests, objects: objects.size, networkRequests: 0 },
  );
  observe(
    "fresh-process actual HTTPS S3 requests preserve explicit credentials and reject inherited tokens",
    true,
    await probeActualStorage(root),
  );
  for (const layout of ["missing-home", "missing-secrets", "missing-config"]) {
    const target = join(root, layout);
    if (layout !== "missing-home") mkdirSync(target, { mode: 0o700 });
    if (layout === "missing-config") mkdirSync(join(target, "secrets"), { mode: 0o700 });
    const defaults = loadRunnerTranscriptObjects(target);
    assert(!existsSync(join(target, "runner-transcripts")));
    await defaults.write("default", Buffer.from(layout));
    assert.equal(
      Buffer.from(await loadRunnerTranscriptObjects(target).read("default")).toString(),
      layout,
    );
    assert(!existsSync(join(target, "secrets", "runner-transcript-storage.json")));
  }
  const localHome = await migratedHome(join(root, "local-home"));
  assert.equal((await cli(root, '{"kind":"local"}', localHome)).code, 0);
  const local = loadRunnerTranscriptObjects(localHome);
  await local.write("restart", Buffer.from("persistent transcript"));
  assert.equal(
    Buffer.from(await loadRunnerTranscriptObjects(localHome).read("restart")).toString(),
    "persistent transcript",
  );
  let localObservations = 0;
  await probeRunnerTranscripts(
    join(root, "local-transcripts"),
    (name, passed) => {
      assert(passed, name);
      localObservations++;
    },
    local,
  );
  assert(localObservations > 5);
  observe(
    "local disk configuration preserves scoped uploads, sealing, restart and digest checks",
    true,
    {
      transcriptObservations: localObservations,
      storage: "local",
      directoryMode: statSync(join(localHome, "runner-transcripts")).mode & 0o777,
    },
  );
  configureRunnerTranscriptStorage(localHome, JSON.stringify(config));
  const remote = loadRunnerTranscriptObjects(localHome);
  const uploaded = new Map<string, string>();
  let downloads = 0;
  try {
    S3Client.prototype.file = function (key, ...args) {
      return Object.assign(nativeFile.call(this, key, ...args), {
        async write(payload: Uint8Array) {
          const text = Buffer.from(payload).toString();
          uploaded.set(key, text);
          return Buffer.byteLength(text);
        },
        stream() {
          downloads++;
          if (!uploaded.has(key)) throw Object.assign(new Error("missing"), { code: "NoSuchKey" });
          return new Blob([uploaded.get(key)!]).stream();
        },
      });
    };
    const text = async (key: string) => Buffer.from(await remote.read(key)).toString();
    const files = readdirSync(join(localHome, "runner-transcripts"));
    await assert.rejects(text("restart"), /missing/);
    assert.equal(downloads, 1);
    await remote.write("remote-only", Buffer.from("S3 transcript"));
    assert.deepEqual(readdirSync(join(localHome, "runner-transcripts")), files);
    chmodSync(join(localHome, "runner-transcripts"), 0o755);
    assert.equal(await text("remote-only"), "S3 transcript");
    chmodSync(join(localHome, "runner-transcripts"), 0o700);
    assert.equal(downloads, 2);
  } finally {
    S3Client.prototype.file = nativeFile;
  }
  observe(
    "missing configuration defaults to local and S3 replaces reads and writes without the local directory",
    true,
    {
      missingLayouts: 3,
      remoteUploads: uploaded.size,
      remoteDownloads: downloads,
      localHistoryReadable: false,
    },
  );
}

async function probeActualStorage(root: string) {
  const key = join(root, "s3.key"),
    cert = join(root, "s3.pem");
  const generated = Bun.spawnSync(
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
    { stdout: "ignore", stderr: "pipe" },
  );
  assert.equal(generated.exitCode, 0, generated.stderr.toString());
  chmodSync(key, 0o600);
  const payloads = new Map<string, string>();
  const requests: { method: string; explicitCredential: boolean; explicitToken: boolean }[] = [];
  let expectedToken: string | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { key: readFileSync(key), cert: readFileSync(cert) },
    async fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({
        method: request.method,
        explicitCredential: (request.headers.get("authorization") ?? "").includes(
          `Credential=${config.accessKeyId}/`,
        ),
        explicitToken: request.headers.get("x-amz-security-token") === expectedToken,
      });
      if (request.method === "PUT") {
        payloads.set(path, await request.text());
        return new Response(null, { headers: { etag: '"proof"' } });
      }
      return new Response(payloads.get(path) ?? null, { status: payloads.has(path) ? 200 : 404 });
    },
  });
  try {
    for (const mode of ["absent", "ambient", "stored"]) {
      const home = join(root, `https-${mode}`);
      expectedToken = mode === "stored" ? "explicit-fixture-session" : null;
      configureRunnerTranscriptStorage(
        home,
        JSON.stringify({
          ...config,
          endpoint: `https://127.0.0.1:${server.port}`,
          ...(expectedToken ? { sessionToken: expectedToken } : {}),
        }),
      );
      const before = requests.length;
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", new URL(import.meta.url).pathname, "s3-client"],
        {
          env: {
            PATH: process.env.PATH,
            HOME: root,
            PAWS_HOME: home,
            NODE_EXTRA_CA_CERTS: cert,
            ...(mode !== "absent"
              ? {
                  S3_SESSION_TOKEN: "ambient-fixture-session",
                  AWS_SESSION_TOKEN: "ambient-fixture-session",
                }
              : {}),
            PAWS_EXPECT_STORAGE_DENIAL: mode === "ambient" ? "1" : "0",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 10000,
        },
      );
      const [code, out, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      assert.equal(code, 0, out + error);
      for (const value of [
        config.accessKeyId,
        config.secretAccessKey,
        "ambient-fixture-session",
        "explicit-fixture-session",
      ])
        assert(!`${out}${error}`.includes(value));
      assert.equal(requests.length - before, mode === "ambient" ? 0 : 2);
    }
    assert(requests.every((request) => request.explicitCredential && request.explicitToken));
    return {
      httpsVerified: true,
      requests: requests.length,
      ambientRejectedBeforeNetwork: true,
      explicitStoredToken: true,
    };
  } finally {
    await server.stop(true);
  }
}

if (import.meta.main && process.argv[2] === "s3-client") {
  if (process.env.PAWS_EXPECT_STORAGE_DENIAL === "1")
    assert.throws(
      () => loadRunnerTranscriptObjects(process.env.PAWS_HOME!),
      /configuration is missing or invalid/,
    );
  else {
    const objects = loadRunnerTranscriptObjects(process.env.PAWS_HOME!);
    await objects.write("actual.jsonl", Buffer.from("raw proof\n"));
    assert.equal(Buffer.from(await objects.read("actual.jsonl")).toString(), "raw proof\n");
  }
  console.log("Storage child verified.");
} else if (import.meta.main) {
  const root = mkdtempSync(join(tmpdir(), "paws-transcript-config-"));
  const observations: unknown[] = [];
  for (const probe of [
    probeRunnerTranscriptStorage,
    probeRunnerTranscriptStartup,
    probeRunnerTranscriptAdapters,
  ])
    await probe(root, (name, passed, observed) => observations.push({ name, passed, observed }));
  writeFileSync(join(root, "observations.json"), JSON.stringify(observations, null, 2) + "\n");
  console.log(JSON.stringify({ root, observations: observations.length }));
}
