import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { EnvSource, PawsRole } from "../config";
import {
  envelopeSubkey,
  readSecretFile,
  refreshStoredSecrets,
  saveSecret,
  storedSecrets,
} from "../credentials";
import {
  createS3RunFileObjects,
  missingRunFileObject,
  S3_OBJECT_PREFIXES,
  withSealedRunFileObjects,
  type RunFileObjects,
} from "../run-files";
import { loadRunnerTranscriptS3, runnerStorageSettings } from "../runner-transcript-config";

export type StorageMode = "local" | "shared";

export class SharedStorageError extends Error {}

export const SHARED_KEY_CHECK_FILE = "shared-key-check";
const SHARED_KEY_CHECK_OBJECT = "key-check";
const KEY_CHECK_TEXT = "paws shared key check v1";
const OBJECT_KEY_PURPOSE = "paws-shared-objects";

const RETAIN_KEY =
  "To keep the key a single-host install already uses, set PAWS_SECRET_KEY to the output of `base64 < ~/.paws/secrets/.envelope-key` from that host.";

/** `PAWS_STORAGE`, `local` unless set: shared storage is an explicit choice for every role. */
export function storageModeOf(source: EnvSource): StorageMode {
  const value = source.PAWS_STORAGE?.trim() || null;
  if (value === null) return "local";
  if (value !== "local" && value !== "shared")
    throw new SharedStorageError(`PAWS_STORAGE must be local or shared, got ${value}.`);
  return value;
}

/** The startup note for a web or worker process that keeps its key and files on its own disk. */
export function localStorageNote(role: PawsRole): string | null {
  return role === "all"
    ? null
    : `PAWS_ROLE=${role} runs with PAWS_STORAGE=local: this instance reads its envelope key and files from PAWS_HOME. Set PAWS_STORAGE=shared to check the shared database, key and bucket before it starts.`;
}

export function requireSharedSettings(source: EnvSource, databaseUrl: string | null): void {
  if (databaseUrl === null)
    throw new SharedStorageError(
      "Shared storage needs PAWS_DATABASE_URL naming the Postgres server every Paws instance uses. Paws does not open PGlite in shared mode.",
    );
  const text = source.PAWS_SECRET_KEY?.trim() || null;
  if (text === null)
    throw new SharedStorageError(
      `Shared storage needs PAWS_SECRET_KEY, the base64 envelope key every Paws instance of this deployment uses. Paws does not create a key file in shared mode. ${RETAIN_KEY}`,
    );
  const key = Buffer.from(text, "base64");
  if (key.length !== 32 || key.toString("base64") !== text)
    throw new SharedStorageError("PAWS_SECRET_KEY must be 32 bytes in base64.");
  // Paws decrypts with the process's PAWS_SECRET_KEY; this check never writes the environment.
  if ((process.env.PAWS_SECRET_KEY?.trim() || null) !== text)
    throw new SharedStorageError(
      "Shared storage reads PAWS_SECRET_KEY from the process environment, and it holds a different key or none. Start the process with the deployment's PAWS_SECRET_KEY in its environment.",
    );
}

function undecryptable(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Could not decrypt Paws credentials");
}

export async function verifySharedKey(secretsDir: string): Promise<void> {
  const mismatch = new SharedStorageError(
    `PAWS_SECRET_KEY does not decrypt the secrets in the database: they were written with a different key. Start every instance with the key the deployment already uses; do not reset the database. ${RETAIN_KEY}`,
  );
  const path = join(secretsDir, SHARED_KEY_CHECK_FILE);
  const opened = (name: string): string | null => {
    try {
      return readSecretFile(join(secretsDir, name), false);
    } catch (error) {
      if (undecryptable(error)) throw mismatch;
      throw error;
    }
  };
  for (const row of storedSecrets() ?? []) opened(row.name);
  if (opened(SHARED_KEY_CHECK_FILE) === null)
    // The row is written once: of two first starts with different keys, only one inserts it.
    await saveSecret(path, KEY_CHECK_TEXT, true).catch(async (error: unknown) => {
      await refreshStoredSecrets();
      if (opened(SHARED_KEY_CHECK_FILE) === null) throw error;
    });
  if (opened(SHARED_KEY_CHECK_FILE) !== KEY_CHECK_TEXT) throw mismatch;
}

export type SharedObjects = RunFileObjects & {
  where: string;
  check(): Promise<void>;
};

function openSharedObjects(home: string, secretsDir: string): SharedObjects | null {
  const s3 = loadRunnerTranscriptS3(home);
  if (s3 === null) return null;
  const settings = runnerStorageSettings(home);
  const host = settings.endpoint === null ? null : safeHost(settings.endpoint);
  const where = `bucket ${s3.bucket}${host === null ? "" : ` at ${host}`}`;
  const raw = createS3RunFileObjects("shared object", s3);
  const prefixed = (key: string) => `${S3_OBJECT_PREFIXES.shared}/${key}`;
  const store: RunFileObjects = {
    write: (key, bytes) => raw.write(prefixed(key), bytes),
    read: (key) => raw.read(prefixed(key)),
    delete: (key) => raw.delete(prefixed(key)),
  };
  const key = envelopeSubkey(secretsDir, OBJECT_KEY_PURPOSE);
  const sealed = withSealedRunFileObjects(store, key);
  // Opens bytes already read, so a failure here is about the key, never the network.
  const open = (name: string, bytes: Uint8Array) =>
    withSealedRunFileObjects({ ...store, read: async () => bytes }, key).read(name);
  return { ...sealed, where, check: () => checkObjects(sealed, store, open, where, s3.redact) };
}

export function requireSharedObjects(home: string, secretsDir: string): SharedObjects {
  const objects = openSharedObjects(home, secretsDir);
  if (objects === null)
    throw new SharedStorageError(
      "Shared storage needs an S3-compatible bucket: set PAWS_S3_BUCKET, PAWS_S3_ENDPOINT, PAWS_S3_REGION, PAWS_S3_ACCESS_KEY_ID and PAWS_S3_SECRET_ACCESS_KEY, or save them in Workspace › Storage from an instance on the same database.",
    );
  return objects;
}

function safeHost(endpoint: string): string | null {
  return URL.canParse(endpoint) ? new URL(endpoint).host : null;
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && !error.message.includes(code)
    ? `${error.message} (${code})`
    : error.message;
}

async function checkObjects(
  sealed: RunFileObjects,
  store: RunFileObjects,
  open: (name: string, bytes: Uint8Array) => Promise<Uint8Array>,
  where: string,
  redact: (message: string) => string,
): Promise<void> {
  const unreachable = (error: unknown) =>
    new SharedStorageError(
      redact(
        `Paws could not write, read and delete a test object in ${where}: ${describe(error)}. Check PAWS_S3_BUCKET, PAWS_S3_ENDPOINT, PAWS_S3_REGION, PAWS_S3_ACCESS_KEY_ID and PAWS_S3_SECRET_ACCESS_KEY and that the credentials may put, get and delete objects.`,
      ),
    );
  const mismatch = new SharedStorageError(
    `PAWS_SECRET_KEY does not decrypt ${S3_OBJECT_PREFIXES.shared}/${SHARED_KEY_CHECK_OBJECT} in ${where}: it was written with a different key. Use the key the other Paws instances use, or this deployment's own bucket. ${RETAIN_KEY}`,
  );
  const bytes = new TextEncoder().encode(KEY_CHECK_TEXT);
  const probe = `storage-check/${randomUUID()}`;
  try {
    await sealed.write(probe, bytes);
    const read = await sealed.read(probe).catch(async (error: unknown) => {
      // Report the read failure; a delete failing too would only hide it.
      await sealed.delete(probe).catch(() => undefined);
      throw error;
    });
    await sealed.delete(probe);
    if (!Buffer.from(read).equals(Buffer.from(bytes)))
      throw new Error("the object read back differently from what was written");
  } catch (error) {
    throw unreachable(error);
  }
  const readCheck = async (): Promise<Uint8Array | null> => {
    let stored: Uint8Array;
    try {
      stored = await store.read(SHARED_KEY_CHECK_OBJECT);
    } catch (error) {
      if (missingRunFileObject(error)) return null;
      throw unreachable(error);
    }
    return open(SHARED_KEY_CHECK_OBJECT, stored).catch(() => {
      throw mismatch;
    });
  };
  // Instances reach this check only after the database accepted their key, so every writer
  // here seals the same bytes with the same key and the last write changes nothing.
  let found = await readCheck();
  if (found === null) {
    try {
      await sealed.write(SHARED_KEY_CHECK_OBJECT, bytes);
    } catch (error) {
      throw unreachable(error);
    }
    found = await readCheck();
  }
  if (found === null || !Buffer.from(found).equals(Buffer.from(bytes))) throw mismatch;
}
