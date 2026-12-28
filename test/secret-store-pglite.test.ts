import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveGitHubAppFields, loadGitHubAppCredentials } from "../src/config";
import {
  completeSecretStart,
  readSecretFile,
  removeSecret,
  saveSecret,
  secretFilesOnDisk,
  storedSecrets,
  storeSecretKeys,
  useDatabaseSecrets,
  writeSecretFile,
} from "../src/credentials";
import {
  readSecretSteps,
  SecretConflictError,
  secretRowsSteps,
  writeSecretSteps,
  type Db,
} from "../src/db";
import { realProbe } from "../src/doctor";
import {
  configureRunnerTranscriptStorage,
  loadRunnerTranscriptS3,
} from "../src/runner-transcript-config";
import { setJournalSink } from "../src/journal";
import { describePglite, type PgliteTestDb } from "./pglite-fixtures";
import { tempStore } from "./pglite";
import { waitFor } from "./wait-for";

const open: PgliteTestDb[] = [];
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  for (const handle of open.splice(0)) await handle.close();
});

async function setup(connect: () => Promise<PgliteTestDb>) {
  const handle = await connect();
  open.push(handle);
  const home = mkdtempSync(join(tmpdir(), "paws-secret-store-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return { db: handle.db, home, dir: join(home, "secrets") };
}

async function install(db: Db, dir: string) {
  const secrets = await useDatabaseSecrets(db, dir);
  cleanup.push(() => secrets.close());
  return secrets;
}

function withSecretKey(value: string) {
  const previous = process.env.PAWS_SECRET_KEY;
  process.env.PAWS_SECRET_KEY = value;
  cleanup.push(() => {
    if (previous === undefined) delete process.env.PAWS_SECRET_KEY;
    else process.env.PAWS_SECRET_KEY = previous;
  });
}

test("with PAWS_SECRET_KEY and no .envelope-key file runner storage can be configured again", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-secret-store-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  withSecretKey(randomBytes(32).toString("base64"));
  configureRunnerTranscriptStorage(home, '{"kind":"local"}');
  configureRunnerTranscriptStorage(home, '{"kind":"local"}');
  expect(existsSync(join(home, "secrets", ".envelope-key"))).toBe(false);
  expect(readSecretFile(join(home, "secrets", "runner-transcript-storage.json"))).toBe(
    '{"kind":"local"}',
  );
});

test("doctor reports undecryptable secret files before it loads the runtime", async () => {
  const home = mkdtempSync(join(tmpdir(), "paws-secret-store-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  withSecretKey(randomBytes(32).toString("base64"));
  writeSecretFile(join(home, "secrets", "github-browser-app.json"), "{}");
  withSecretKey(randomBytes(32).toString("base64"));
  const store = await tempStore();
  cleanup.push(() => store.close());
  await expect(realProbe({ PAWS_HOME: home }, store.db)).rejects.toThrow(
    `missing secrets: PAWS_SECRET_KEY does not decrypt github-browser-app.json in files in ${join(home, "secrets")}`,
  );
});

describePglite((connect) => {
  test("concurrent exclusive writes cannot rotate an existing installation token", async () => {
    const { db, dir } = await setup(connect);
    await install(db, dir);
    const path = join(dir, "hetzner-token");
    const saves = await Promise.allSettled([
      saveSecret(path, "fixture-original", true),
      saveSecret(path, "fixture-second", true),
    ]);
    expect(saves[0]?.status).toBe("fulfilled");
    expect(saves[1]?.status).toBe("rejected");
    expect(readSecretFile(path)).toBe("fixture-original");
  });

  test("a write or delete the database refuses rejects and leaves the stored value", async () => {
    const { db, dir } = await setup(connect);
    const path = join(dir, "linear-webhook");
    await install(db, dir);
    await saveSecret(path, "kept");
    let down = false;
    const flaky: Db = {
      ...db,
      run: (body) => (down ? Promise.reject(new Error("database down")) : db.run(body)),
    } as Db;
    await install(flaky, dir);
    expect(() => writeSecretFile(path, "sync")).toThrow("write it with saveSecret");
    down = true;
    await expect(saveSecret(path, "lost")).rejects.toThrow("database down");
    expect(readSecretFile(path)).toBe("kept");
    await expect(removeSecret(path)).rejects.toThrow("database down");
    expect(readSecretFile(path)).toBe("kept");
    await expect(storeSecretKeys([join(dir, "runner-file.key")])).rejects.toThrow("database down");
    expect(readSecretFile(join(dir, "runner-file.key"))).toBeNull();
    down = false;
    await install(db, dir);
    expect(readSecretFile(path)).toBe("kept");
    await storeSecretKeys([join(dir, "runner-file.key")]);
    expect((await db.run(secretRowsSteps)).map((row) => row.name).sort()).toEqual([
      "linear-webhook",
      "runner-file.key",
    ]);
  });

  test("a secret written through the store reads back and the table holds ciphertext only", async () => {
    const { db, dir } = await setup(connect);
    const secrets = await install(db, dir);
    const path = join(dir, "github-webhook");
    expect(await saveSecret(path, "whsec-plaintext")).toBe(true);
    expect(await saveSecret(path, "whsec-plaintext")).toBe(false);
    expect(readSecretFile(path)).toBe("whsec-plaintext");
    expect(existsSync(path)).toBe(false);
    await secrets.close();
    const rows = await db.run(secretRowsSteps);
    expect(rows.map((row) => row.name)).toEqual(["github-webhook"]);
    expect(rows[0]!.ciphertext.startsWith("paws-envelope-v1\n")).toBe(true);
    expect(rows[0]!.ciphertext).not.toContain("whsec-plaintext");

    const reopened = await install(db, dir);
    expect(readSecretFile(path)).toBe("whsec-plaintext");
    await removeSecret(path);
    expect(readSecretFile(path)).toBeNull();
    await reopened.close();
    expect(await db.run(secretRowsSteps)).toEqual([]);
  });

  test("loose plaintext cannot supply GitHub App settings before or after startup", async () => {
    const { db, home, dir } = await setup(connect);
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, "github-browser-app.json");
    const text = JSON.stringify({
      appId: "1",
      clientId: "client",
      clientSecret: "secret",
      privateKeyPem: "bad",
    });
    writeFileSync(path, text);
    expect(loadGitHubAppCredentials(home)).toBeNull();
    await install(db, dir);
    expect(loadGitHubAppCredentials(home)).toBeNull();
    expect(await db.run(secretRowsSteps)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  test("with PAWS_SECRET_KEY and no .envelope-key file the control plane reads its secrets", async () => {
    const { db, home, dir } = await setup(connect);
    withSecretKey(randomBytes(32).toString("base64"));
    await install(db, dir);
    const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    await saveSecret(join(dir, "github-app.pem"), key);
    await saveSecret(
      join(dir, "github-app.json"),
      JSON.stringify({
        appId: "1",
        clientId: "client",
        clientSecret: "secret",
        privateKeyPath: join(dir, "github-app.pem"),
      }),
    );
    expect(existsSync(join(dir, ".envelope-key"))).toBe(false);
    expect(loadGitHubAppCredentials(home)).toBeNull();
    await saveGitHubAppFields(home, {
      appId: "1",
      clientId: "client",
      clientSecret: "secret",
      privateKeyPem: key,
    });
    const app = loadGitHubAppCredentials(home);
    expect(app?.appId).toBe("1");
    expect(app?.privateKeyPem).toBe(key);
    withSecretKey(randomBytes(32).toString("base64"));
    expect(() => readSecretFile(join(dir, "github-app.pem"), false)).toThrow(
      "Could not decrypt Paws credentials",
    );
  });

  test("the import copies each file secret that has no row yet, once", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-webhook"), "linear-secret");
    mkdirSync(join(dir, "runner-identity"), { mode: 0o700 });
    writeSecretFile(join(dir, "runner-identity", "agent-read-tokens.json"), "[]");
    const fileCiphertext = readFileSync(join(dir, "linear-webhook"), "utf8");
    const tokensCiphertext = readFileSync(
      join(dir, "runner-identity/agent-read-tokens.json"),
      "utf8",
    );
    const lines: string[] = [];
    cleanup.push(setJournalSink((line) => lines.push(line)));

    const first = await install(db, dir);
    expect(lines).toContain("Copied 2 secret files into the database.");
    expect(readSecretFile(join(dir, "linear-webhook"))).toBe("linear-secret");
    expect(readSecretFile(join(dir, "runner-identity", "agent-read-tokens.json"))).toBe("[]");
    await saveSecret(join(dir, "linear-webhook"), "rotated");
    await first.close();
    const rows = await db.run(secretRowsSteps);
    expect(
      rows.find((row) => row.name === "runner-identity/agent-read-tokens.json")?.ciphertext,
    ).toBe(tokensCiphertext);
    expect(existsSync(join(dir, "linear-webhook"))).toBe(false);
    const [retired] = readdirSync(dir).filter((name) => name.startsWith(".retired-"));
    expect(retired).toMatch(/^\.retired-\d{8}T\d{6}Z$/);
    expect(lines).toContain(`Moved 2 secret files held in the database to ${retired}.`);
    expect(statSync(join(dir, retired!)).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dir, retired!, "linear-webhook"), "utf8")).toBe(fileCiphertext);
    expect(
      readFileSync(join(dir, retired!, "runner-identity/agent-read-tokens.json"), "utf8"),
    ).toBe(tokensCiphertext);

    lines.length = 0;
    await install(db, dir);
    expect(lines).toEqual([]);
    expect(readSecretFile(join(dir, "linear-webhook"))).toBe("rotated");
    await first.close();

    writeSecretFile(join(dir, "tailscale-authkey"), "tskey");
    await install(db, dir);
    expect(lines[0]).toBe("Copied 1 secret file into the database.");
    expect(lines).toHaveLength(2);
    expect(readSecretFile(join(dir, "tailscale-authkey"))).toBe("tskey");
    expect((await db.run(secretRowsSteps)).length).toBe(3);

    await removeSecret(join(dir, "tailscale-authkey"));
    lines.length = 0;
    await install(db, dir);
    expect(lines).toEqual([]);
    expect(existsSync(join(dir, "tailscale-authkey"))).toBe(false);
    expect(readSecretFile(join(dir, "tailscale-authkey"))).toBeNull();
    await saveSecret(join(dir, "tailscale-authkey"), "tskey-2", true);
    expect(readSecretFile(join(dir, "tailscale-authkey"))).toBe("tskey-2");
    await expect(saveSecret(join(dir, "tailscale-authkey"), "again", true)).rejects.toThrow(
      "already exists",
    );
  });

  test("generated keys kept in files are copied, and an uncopied key file is never replaced", async () => {
    const { db, dir } = await setup(connect);
    const names = [
      "runner-file.key",
      "runner-event.key",
      "runner-transcript.key",
      "agent-session.key",
    ];
    const paths = names.map((name) => join(dir, name));
    await storeSecretKeys(paths);
    const values = paths.map((path) => readSecretFile(path));
    const files = paths.map((path) => readFileSync(path, "utf8"));
    await install(db, dir);
    await storeSecretKeys(paths);
    expect(paths.map((path) => readSecretFile(path))).toEqual(values);
    const rows = await db.run(secretRowsSteps);
    expect(names.map((name) => rows.find((row) => row.name === name)?.ciphertext)).toEqual(files);
    expect(paths.some((path) => existsSync(path))).toBe(false);
    await removeSecret(paths[0]!);
    writeFileSync(paths[0]!, files[0]!, { mode: 0o600 });
    await install(db, dir);
    await expect(storeSecretKeys(paths)).rejects.toThrow("will not replace it with a new key");
    expect(readFileSync(paths[0]!, "utf8")).toBe(files[0]!);
  });

  test("only a file equal to its live row is moved aside; the others stay and are journaled by name", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-webhook"), "marker-same");
    writeSecretFile(join(dir, "github-webhook"), "marker-new");
    const newer = readFileSync(join(dir, "github-webhook"), "utf8");
    rmSync(join(dir, "github-webhook"));
    writeSecretFile(join(dir, "github-webhook"), "marker-stale");
    writeSecretFile(join(dir, "tailscale-authkey"), "marker-deleted");
    writeSecretFile(join(dir, "setup-token"), "marker-setup");
    writeFileSync(join(dir, "linear-oauth.json.pre-postgres-1"), "marker-backup", { mode: 0o600 });
    await db.run((q) => writeSecretSteps(q, "github-webhook", newer, null));
    await db.run((q) => writeSecretSteps(q, "tailscale-authkey", "sealed", null));
    await db.run((q) => writeSecretSteps(q, "tailscale-authkey", null, 1));
    const earlier = [0, 1000].map(
      (ms) => `.retired-${new Date(Date.now() + ms).toISOString().replace(/[-:]|\.\d+/g, "")}`,
    );
    for (const name of earlier) {
      mkdirSync(join(dir, name), { mode: 0o700 });
      writeFileSync(join(dir, name, "linear-webhook"), "earlier", { mode: 0o600 });
    }
    const lines: string[] = [];
    cleanup.push(setJournalSink((line) => lines.push(line)));

    const secrets = await useDatabaseSecrets(db, dir, { files: ["setup-token"] });
    cleanup.push(() => secrets.close());
    expect(lines).toContain("secret file kept, it differs from the secret table: github-webhook");
    expect(lines).toContain("secret file kept, no row in the secret table: tailscale-authkey");
    expect(lines.join("\n")).not.toContain("marker-");
    for (const name of [".envelope-key", "setup-token", "github-webhook", "tailscale-authkey"])
      expect(existsSync(join(dir, name))).toBe(true);
    expect(existsSync(join(dir, "linear-oauth.json.pre-postgres-1"))).toBe(true);
    expect(existsSync(join(dir, "linear-webhook"))).toBe(false);
    const [retired] = readdirSync(dir).filter(
      (name) => name.startsWith(".retired-") && !earlier.includes(name),
    );
    expect(readdirSync(join(dir, retired!))).toEqual(["linear-webhook"]);
    for (const name of earlier)
      expect(readFileSync(join(dir, name, "linear-webhook"), "utf8")).toBe("earlier");
    expect(readSecretFile(join(dir, "linear-webhook"))).toBe("marker-same");
    expect(secretFilesOnDisk(dir)).toEqual({ kept: 2, retired: [...earlier, retired!].sort() });
  });

  test("a start deletes a retired folder 24 hours old whose rows decrypt, after a completed start", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-webhook"), "marker-ok");
    writeSecretFile(join(dir, "github-webhook"), "marker-bad");
    const now = Date.now();
    await (await useDatabaseSecrets(db, dir, { deleteRetired: { now } })).close();
    const stamp = (hours: number) =>
      `.retired-${new Date(now - hours * 3_600_000).toISOString().replace(/[-:]|\.\d+/g, "")}`;
    const [moved] = readdirSync(dir).filter((name) => name.startsWith(".retired-"));
    const [old, young, bad] = [stamp(25), stamp(2), stamp(26)];
    renameSync(join(dir, moved!), join(dir, old));
    for (const folder of [young, bad]) {
      mkdirSync(join(dir, folder, "nested"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, folder, "linear-webhook"), "marker-copy", { mode: 0o600 });
    }
    writeFileSync(join(dir, bad, "nested", "github-webhook"), "marker-copy", { mode: 0o600 });
    await db.run((q) => writeSecretSteps(q, "nested/github-webhook", "marker-garbage", null));
    writeFileSync(join(dir, "outside"), "marker-outside", { mode: 0o600 });
    const second = await useDatabaseSecrets(db, dir, { deleteRetired: { now } });
    expect(existsSync(join(dir, old))).toBe(true);
    expect(secretFilesOnDisk(dir).retired).toContain(
      `${old} (kept, the previous start did not complete)`,
    );
    await second.close();

    completeSecretStart(dir);
    const lines: string[] = [];
    cleanup.push(setJournalSink((line) => lines.push(line)));
    const secrets = await useDatabaseSecrets(db, dir, { deleteRetired: { now } });
    cleanup.push(() => secrets.close());
    expect(existsSync(join(dir, old))).toBe(false);
    expect(lines).toContain(`Deleted ${old} with 2 secret files held in the database.`);
    expect(lines.join("\n")).not.toContain("marker-");
    expect(readFileSync(join(dir, young, "linear-webhook"), "utf8")).toBe("marker-copy");
    expect(readFileSync(join(dir, bad, "nested", "github-webhook"), "utf8")).toBe("marker-copy");
    expect(readFileSync(join(dir, "outside"), "utf8")).toBe("marker-outside");
    expect(existsSync(join(dir, ".envelope-key"))).toBe(true);
    expect(secretFilesOnDisk(dir).retired).toEqual(
      [
        `${young} (kept until it is 24 hours old)`,
        `${bad} (kept, 1 of its files did not decrypt from the secret table)`,
      ].sort(),
    );
  });

  test("a nested folder's own envelope key still opens its imported rows", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-webhook"), "top");
    const nested = join(dir, "runner-identity");
    mkdirSync(nested, { mode: 0o700 });
    writeFileSync(join(nested, ".envelope-key"), randomBytes(32), { mode: 0o600 });
    writeSecretFile(join(nested, "agent-read-tokens.json"), "sealed-nested");
    writeFileSync(join(nested, "runner-command-key.pem"), "plain-nested", { mode: 0o600 });
    expect(readFileSync(join(nested, ".envelope-key"))).not.toEqual(
      readFileSync(join(dir, ".envelope-key")),
    );
    await install(db, dir);
    expect(readSecretFile(join(dir, "linear-webhook"))).toBe("top");
    expect(readSecretFile(join(nested, "agent-read-tokens.json"))).toBe("sealed-nested");
    expect(readSecretFile(join(nested, "runner-command-key.pem"))).toBe("plain-nested");
  });

  test("a stale transcript storage file never overrides the settings in the table", async () => {
    const { db, home, dir } = await setup(connect);
    const first = await install(db, dir);
    await saveSecret(join(dir, "runner-transcript-storage.json"), '{"kind":"local"}');
    await first.close();
    writeFileSync(join(dir, "runner-transcript-storage.json"), "invalid", { mode: 0o600 });
    await install(db, dir);
    expect(loadRunnerTranscriptS3(home)).toBeNull();
  });

  test("the import skips run-data stores and large files, and they stay files", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-webhook"), "linear-secret");
    for (const store of ["runner-identity/inputs", "runner-identity/artifacts", "linear-inputs"]) {
      mkdirSync(join(dir, store), { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, store, "blob"), "run data", { mode: 0o600 });
    }
    writeFileSync(join(dir, "too-large"), "x".repeat(1_048_577), { mode: 0o600 });

    const store = await install(db, dir);
    expect((await db.run(secretRowsSteps)).map((row) => row.name)).toEqual(["linear-webhook"]);
    expect(readFileSync(join(dir, "runner-identity", "inputs", "blob"), "utf8")).toBe("run data");
    await store.close();
  });

  test("a backup beside an owned secret file stays on disk and is journaled, not copied", async () => {
    const { db, dir } = await setup(connect);
    writeSecretFile(join(dir, "linear-oauth.json"), "current-oauth");
    writeFileSync(join(dir, "linear-oauth.json.pre-reset-x"), "old-oauth", { mode: 0o600 });
    const lines: string[] = [];
    cleanup.push(setJournalSink((line) => lines.push(line)));

    const store = await install(db, dir);
    expect((await db.run(secretRowsSteps)).map((row) => row.name)).toEqual(["linear-oauth.json"]);
    expect(lines).toContain(
      "secret file not copied, not a Paws secret name: linear-oauth.json.pre-reset-x",
    );
    expect(lines.join("\n")).not.toMatch(/old-oauth|current-oauth/);
    expect(readFileSync(join(dir, "linear-oauth.json.pre-reset-x"), "utf8")).toBe("old-oauth");
    await store.close();
  });

  test("the import copies only owned names, prunes retired and scratch folders and follows no symlinks", async () => {
    const { db, dir } = await setup(connect);
    const identity = join(dir, "runner-identity");
    for (const folder of [
      identity,
      join(dir, ".retired-20261127"),
      join(identity, ".certificate-x"),
    ])
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    const marker = "synthetic-marker";
    writeFileSync(join(identity, "runner-command-key.pem"), marker, { mode: 0o600 });
    writeFileSync(join(dir, `github-user-grant-${"a".repeat(64)}.grant`), marker);
    writeFileSync(join(dir, "github-connect-01M8FK62JP"), marker);
    writeFileSync(join(dir, "agent-auth-device-01M8FK62JP"), marker);
    writeFileSync(join(dir, ".retired-20261127", "linear-webhook"), marker);
    writeFileSync(join(identity, ".certificate-x", "key.pem"), marker);
    writeFileSync(join(dir, "linear-oauth.json.pre-postgres-20261113T0107"), marker);
    writeFileSync(join(dir, "public-tls.key"), marker);
    mkdirSync(join(dir, "elsewhere"), { mode: 0o700 });
    writeFileSync(join(dir, "elsewhere", "github-webhook"), marker);
    symlinkSync(join(dir, "elsewhere", "github-webhook"), join(dir, "github-webhook"));
    symlinkSync(join(dir, ".retired-20261127"), join(dir, "linear-inputs-link"));
    const previous = process.env.PAWS_TLS_KEY_PATH;
    process.env.PAWS_TLS_KEY_PATH = join(dir, "public-tls.key");
    cleanup.push(() => {
      if (previous === undefined) delete process.env.PAWS_TLS_KEY_PATH;
      else process.env.PAWS_TLS_KEY_PATH = previous;
    });
    const lines: string[] = [];
    cleanup.push(setJournalSink((line) => lines.push(line)));

    const first = await install(db, dir);
    expect((await db.run(secretRowsSteps)).map((row) => row.name).sort()).toEqual([
      "agent-auth-device-01M8FK62JP",
      "github-connect-01M8FK62JP",
      `github-user-grant-${"a".repeat(64)}.grant`,
      "runner-identity/runner-command-key.pem",
    ]);
    expect(readSecretFile(join(identity, "runner-command-key.pem"))).toBe(marker);
    expect(lines.filter((line) => line.startsWith("secret file not copied, ")).sort()).toEqual([
      "secret file not copied, not a Paws secret name: elsewhere/github-webhook",
      "secret file not copied, not a Paws secret name: linear-oauth.json.pre-postgres-20261113T0107",
    ]);
    expect(lines.join("\n")).not.toContain(marker);
    await first.close();
    lines.length = 0;
    await install(db, dir);
    expect(lines).toEqual([]);
    expect(existsSync(join(dir, "linear-oauth.json.pre-postgres-20261113T0107"))).toBe(true);
  });

  test("a plaintext secret file is imported encrypted, and a key another instance stored wins", async () => {
    const { db, dir } = await setup(connect);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "exe-dev-token"), "plain-token", { mode: 0o600 });
    await install(db, dir);
    expect(readSecretFile(join(dir, "exe-dev-token"))).toBe("plain-token");
    const row = (await db.run(secretRowsSteps)).find((entry) => entry.name === "exe-dev-token");
    expect(row?.ciphertext.startsWith("paws-envelope-v1\n")).toBe(true);
    expect(row?.ciphertext).not.toContain("plain-token");

    const key = join(dir, "runner-file.key");
    await storeSecretKeys([key]);
    const stored = readSecretFile(key);
    const winner = (await db.run(secretRowsSteps)).find(
      (entry) => entry.name === "runner-file.key",
    )!;
    const write = async (ciphertext: string | null) => {
      const current = await db.run((q) => readSecretSteps(q, "runner-file.key"));
      await db.run((q) => writeSecretSteps(q, "runner-file.key", ciphertext, current!.version));
    };
    await write(null);
    await install(db, dir);
    expect(readSecretFile(key)).toBeNull();
    await write(winner.ciphertext);
    await storeSecretKeys([key]);
    expect(readSecretFile(key)).toBe(stored);
  });

  test("two writers race a replacement: one wins and the other gets the conflict", async () => {
    const { db } = await setup(connect);
    expect(await db.run((q) => writeSecretSteps(q, "linear-webhook", "marker-a", null))).toBe(1);
    const race = await Promise.allSettled(
      ["marker-b", "marker-c"].map((value) =>
        db.transaction((q) => writeSecretSteps(q, "linear-webhook", value, 1)),
      ),
    );
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const lost = race.find((result) => result.status === "rejected");
    expect(lost?.reason).toBeInstanceOf(SecretConflictError);
    const stored = await db.run((q) => readSecretSteps(q, "linear-webhook"));
    expect(stored?.version).toBe(2);
    await expect(
      db.run((q) => writeSecretSteps(q, "linear-webhook", "marker-d", null)),
    ).rejects.toBeInstanceOf(SecretConflictError);
  });

  test("a rolled-back write leaves no row, and a tombstone survives the import", async () => {
    const { db, dir } = await setup(connect);
    await expect(
      db.transaction(function* (q) {
        yield* writeSecretSteps(q, "github-webhook", "marker", null);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await db.run((q) => readSecretSteps(q, "github-webhook"))).toBeNull();

    writeSecretFile(join(dir, "tailscale-authkey"), "marker-file");
    await install(db, dir);
    await removeSecret(join(dir, "tailscale-authkey"));
    const tombstone = { value: null, version: 2 };
    expect(await db.run((q) => readSecretSteps(q, "tailscale-authkey"))).toMatchObject(tombstone);
    await install(db, dir);
    expect(await db.run((q) => readSecretSteps(q, "tailscale-authkey"))).toMatchObject(tombstone);
    expect(readSecretFile(join(dir, "tailscale-authkey"))).toBeNull();
  });

  test("a rotation another process writes is read here on the next refresh", async () => {
    const { db, dir } = await setup(connect);
    const path = join(dir, "linear-webhook");
    const secrets = await useDatabaseSecrets(db, dir, { refreshMs: 10 });
    cleanup.push(() => secrets.close());
    const sealed = () => storedSecrets()!.find((row) => row.name === "linear-webhook")!.ciphertext;
    await saveSecret(path, "marker-first");
    const first = sealed();
    await saveSecret(path, "marker-second");
    expect(readSecretFile(path)).toBe("marker-second");
    await db.run((q) => writeSecretSteps(q, "linear-webhook", first, 2));
    await waitFor(() => readSecretFile(path) === "marker-first", { what: "the rotated secret" });
    await db.run((q) => writeSecretSteps(q, "linear-webhook", null, 3));
    await waitFor(() => readSecretFile(path) === null, { what: "the removed secret" });
    await expect(saveSecret(path, "marker-third", true)).resolves.toBe(true);
  });
});
