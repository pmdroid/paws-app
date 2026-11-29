import { journalCaught } from "../journal";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

export const SECRET_PREFIX = "paws-envelope-v1\n";
const PREFIX = SECRET_PREFIX;
const KEY_FILE = ".envelope-key";

export type SecretTable = {
  dir: string;
  rows: Map<string, string>;
  files: ReadonlySet<string>;
  write(name: string, ciphertext: string | null, exclusive: boolean): Promise<void>;
  writeAll(rows: { name: string; ciphertext: string }[]): Promise<void>;
};

let table: SecretTable | null = null;

export function useSecretTable(next: SecretTable | null): void {
  table = next;
}

export function storedSecrets(): { name: string; ciphertext: string }[] | null {
  return table && [...table.rows].map(([name, ciphertext]) => ({ name, ciphertext }));
}

const FILE_STORES = [
  "linear-inputs/",
  "linear-artifacts/",
  "runner-identity/inputs/",
  "runner-identity/artifacts/",
];

export function isStoredSecretName(name: string): boolean {
  const path = name.split("\\").join("/");
  return !FILE_STORES.some((prefix) => path.startsWith(prefix));
}

function tableName(path: string): string | null {
  if (table === null) return null;
  const name = relative(resolve(table.dir), resolve(path));
  return name === "" ||
    name.startsWith("..") ||
    isAbsolute(name) ||
    !isStoredSecretName(name) ||
    table.files.has(name)
    ? null
    : name;
}

export function isTableSecretFile(path: string): boolean {
  return tableName(path) !== null;
}

export function uncopiedSecretFile(path: string): boolean {
  const name = tableName(path);
  return name !== null && !table!.rows.has(name) && existsSync(path);
}

export function secretFileExists(path: string): boolean {
  const name = tableName(path);
  return name === null ? existsSync(path) : table!.rows.has(name);
}

export async function saveSecret(path: string, value: string, exclusive = false): Promise<boolean> {
  const name = tableName(path);
  if (name === null) return writeSecretFile(path, value, exclusive);
  const store = table!;
  if (store.rows.has(name)) {
    if (exclusive) throw new Error("Paws credential file already exists.");
    if (readSecretFile(path, false) === value) return false;
  }
  const ciphertext = sealSecret(dirname(path), basename(path), value);
  await store.write(name, ciphertext, exclusive);
  store.rows.set(name, ciphertext);
  return true;
}

export async function saveSecrets(values: { path: string; value: string }[]): Promise<void> {
  const names = values.map(({ path }) => tableName(path));
  if (table === null || names.some((name) => name === null))
    throw new Error("Paws saves these secrets together only in the database secret table.");
  const store = table;
  const rows = values.map(({ path, value }, index) => ({
    name: names[index]!,
    ciphertext: sealSecret(dirname(path), basename(path), value),
  }));
  await store.writeAll(rows);
  for (const row of rows) store.rows.set(row.name, row.ciphertext);
}

export async function removeSecret(path: string): Promise<void> {
  const name = tableName(path);
  if (name === null) return rmSync(path, { force: true });
  const store = table!;
  await store.write(name, null, false);
  store.rows.delete(name);
}

export function openSecretAt(path: string, text: string): string {
  try {
    return decodeSecretEnvelope(basename(path), text, secretKey(dirname(path)));
  } catch {
    throw new Error(
      "Could not decrypt Paws credentials. Restore the envelope key and secret together.",
    );
  }
}

function secretKey(dir: string): Buffer {
  const text = process.env.PAWS_SECRET_KEY;
  if (text === undefined || text === "") return readFileSync(join(dir, KEY_FILE));
  const key = Buffer.from(text, "base64");
  if (key.length !== 32 || key.toString("base64") !== text.trim())
    throw new Error("PAWS_SECRET_KEY must be 32 bytes in base64.");
  return key;
}

export function readSecretFile(path: string, migrate = true): string | null {
  const name = tableName(path);
  if (name !== null) {
    const stored = table!.rows.get(name);
    return stored === undefined ? null : openSecretAt(path, stored);
  }
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  if (!text.startsWith(PREFIX)) {
    if (migrate) writeSecretFile(path, text);
    return text;
  }
  return openSecretAt(path, text);
}

export function decodeSecretEnvelope(name: string, text: string, key: Buffer): string {
  try {
    if (!text.startsWith(PREFIX) || key.length !== 32) throw new Error();
    const envelope = JSON.parse(text.slice(PREFIX.length)) as { key: string; value: string };
    const context = Buffer.from(name);
    const dataKey = decrypt(key, envelope.key, context);
    return decrypt(dataKey, envelope.value, context).toString("utf8");
  } catch {
    throw new Error(
      "Could not decrypt Paws credentials. Restore the envelope key and secret together.",
    );
  }
}

export function writeSecretFile(path: string, value: string, exclusive = false): boolean {
  if (tableName(path) !== null)
    throw new Error("Paws keeps this secret in the database; write it with saveSecret.");
  if (existsSync(path)) {
    if (exclusive) throw new Error("Paws credential file already exists.");
    const current = readFileSync(path, "utf8");
    if (current.startsWith(PREFIX) && readSecretFile(path, false) === value) {
      chmodSync(path, 0o600);
      return false;
    }
  }
  atomicWrite(path, sealSecret(dirname(path), basename(path), value), exclusive);
  return true;
}

export function sealSecret(secretsDir: string, name: string, value: string): string {
  const dataKey = randomBytes(32);
  const context = Buffer.from(name);
  const envelope = {
    key: encrypt(envelopeKey(secretsDir), dataKey, context),
    value: encrypt(dataKey, Buffer.from(value), context),
  };
  return PREFIX + JSON.stringify(envelope);
}

export function openSecret(secretsDir: string, name: string, text: string): string {
  return decodeSecretEnvelope(name, text, envelopeKey(secretsDir));
}

export function envelopeSubkey(secretsDir: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", envelopeKey(secretsDir), Buffer.alloc(0), purpose, 32));
}

function envelopeKey(dir: string): Buffer {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (process.env.PAWS_SECRET_KEY) return secretKey(dir);
  const path = join(dir, KEY_FILE);
  if (!existsSync(path)) {
    const temporary = join(dir, `.key-${randomBytes(16).toString("hex")}`);
    try {
      atomicWrite(temporary, randomBytes(32));
      try {
        linkSync(temporary, path);
        syncDirectory(dir);
      } catch (error) {
        if (!existsSync(path)) throw error;
        journalCaught(error, "files.envelopeKey.linkSync", null);
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  chmodSync(path, 0o600);
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error("Paws envelope key is invalid.");
  return key;
}

function encrypt(key: Buffer, value: Buffer, context: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decrypt(key: Buffer, value: string, context: Buffer): Buffer {
  const bytes = Buffer.from(value, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(context);
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

function atomicWrite(path: string, value: string | Buffer, exclusive = false): void {
  const temporary = `${path}.${randomBytes(16).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, value);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (exclusive) linkSync(temporary, path);
    else renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
