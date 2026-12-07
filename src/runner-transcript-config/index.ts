import type { RunFileObjects } from "../run-files";
import { journalCaught } from "../journal";
import { S3Client } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { constants, closeSync, fstatSync, mkdirSync, openSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { ENV_SETTINGS, envSetting, envSettingRefusal, settingSources } from "../config";
import {
  decodeSecretEnvelope,
  openSecretAt,
  readSecretFile,
  saveSecret,
  storedSecrets,
  writeSecretFile,
} from "../credentials";
import {
  createLocalRunnerTranscriptObjects,
  createS3RunnerTranscriptObjects,
} from "../runner-transcripts";

const FILE = "runner-transcript-storage.json";
const MAX_BYTES = 65_536;
const FAILURE = "Runner transcript storage configuration is missing or invalid.";
const secret = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() === value && withoutControls(value));
const ENDPOINT_RULE = "The endpoint must use https, or http on localhost or your tailnet.";

function privateHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]" || hostname.endsWith(".ts.net")) return true;
  const octets = hostname.split(".").map(Number);
  if (
    octets.length !== 4 ||
    octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  )
    return false;
  return octets[0] === 127 || (octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127);
}

const s3Schema = z
  .object({
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    endpoint: z
      .string()
      .max(2_048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return (
            value.trim() === value &&
            (url.protocol === "https:" ||
              (url.protocol === "http:" && privateHost(url.hostname))) &&
            url.hostname !== "" &&
            url.username === "" &&
            url.password === "" &&
            !/[?#\s]/.test(value) &&
            withoutControls(value)
          );
        } catch {
          journalCaught(FAILURE, "runner-transcript-config.validateEndpoint", null);
          return false;
        }
      }, ENDPOINT_RULE),
    region: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
    accessKeyId: secret(256),
    secretAccessKey: secret(4_096),
    sessionToken: secret(16_384).optional(),
  })
  .strict();
const localSchema = z.strictObject({ kind: z.literal("local") });
const schema = z.union([localSchema, s3Schema]);
const storedSchema = z.union([localSchema, s3Schema.partial()]);

type Field = keyof typeof ENV_SETTINGS.storage;
const FIELDS = Object.keys(ENV_SETTINGS.storage) as Field[];
const CREDENTIALS: readonly Field[] = ["accessKeyId", "secretAccessKey", "sessionToken"];
const fromEnv = (key: Field) => envSetting(process.env, "storage", key);
const leadCredential = () => CREDENTIALS.find((key) => fromEnv(key) !== undefined);
const envHeld = (): Field[] =>
  FIELDS.filter(
    (key) =>
      fromEnv(key) !== undefined || (CREDENTIALS.includes(key) && leadCredential() !== undefined),
  );
const environmentConfig = (): Record<string, string> =>
  Object.fromEntries(
    FIELDS.flatMap((key) => {
      const value = fromEnv(key);
      return value === undefined ? [] : [[key, value]];
    }),
  );
const fromEnvironment = () => envHeld().length > 0;
const withEnvironment = (config: Record<string, unknown>) => ({
  ...Object.fromEntries(
    Object.entries(config).filter(([key]) => !envHeld().includes(key as Field)),
  ),
  ...environmentConfig(),
});

/** The transcript S3 bucket from `PAWS_S3_*` or the stored configuration, or null when transcripts are stored locally. */
export function loadRunnerTranscriptS3(home: string) {
  try {
    return s3From(currentText(home));
  } catch {
    throw new Error(FAILURE);
  }
}

function savedFields(home: string): Partial<z.infer<typeof s3Schema>> {
  const text = storedText(home);
  const stored = text === null ? {} : parseStorage(text);
  return "kind" in stored ? {} : stored;
}

function currentText(home: string): string | null {
  if (!fromEnvironment()) return storedText(home);
  return JSON.stringify(withEnvironment(savedFields(home)));
}

function storedText(home: string): string | null {
  if (storedSecrets() !== null) return readSecretFile(join(home, "secrets", FILE), false);
  return withSecrets(home, false, (directory) => {
    const stored = readProtected(directory, FILE, MAX_BYTES, true);
    if (stored === null) return null;
    const encrypted = stored.toString("utf8");
    if (!encrypted.startsWith("paws-envelope-v1\n")) throw new Error();
    return process.env.PAWS_SECRET_KEY
      ? openSecretAt(join(directory, FILE), encrypted)
      : decodeSecretEnvelope(FILE, encrypted, readProtected(directory, ".envelope-key", 32)!);
  });
}

function s3From(plain: string | null) {
  if (plain === null) return null;
  const config = schema.parse(JSON.parse(plain));
  if ("kind" in config) return null;
  const client = new S3Client({ ...config, sessionToken: config.sessionToken ?? "" });
  const token = new URL(client.presign("paws-config-check")).searchParams.get(
    "X-Amz-Security-Token",
  );
  if (token !== (config.sessionToken ?? null)) throw new Error();
  const credentials = CREDENTIALS.map((key) => config[key])
    .filter((value) => value !== undefined)
    .sort((a, b) => b.length - a.length);
  const redact = (message: string) =>
    credentials.reduce((text, value) => text.replaceAll(value, "[redacted]"), message);
  return { client, bucket: config.bucket, redact };
}

export class RunnerStorageSettingsError extends Error {}
export class RunnerStorageEnvironmentError extends RunnerStorageSettingsError {}

export function runnerStorageSettings(home: string) {
  const environment = fromEnvironment();
  const text = storedText(home);
  const current = currentText(home);
  const parsed = current === null ? null : (JSON.parse(current) as Record<string, string>);
  const config: Partial<z.infer<typeof s3Schema>> | null =
    parsed === null || "kind" in parsed ? null : parsed;
  return {
    kind: config === null ? ("local" as const) : ("s3" as const),
    bucket: config?.bucket ?? null,
    endpoint: config?.endpoint ?? null,
    region: config?.region ?? null,
    accessKeyId: config?.accessKeyId ?? null,
    hasSecretAccessKey: config?.secretAccessKey !== undefined,
    hasSessionToken: config?.sessionToken !== undefined,
    sources: storageSources(home),
    source: environment
      ? ("environment" as const)
      : text === null
        ? ("default" as const)
        : ("settings" as const),
  };
}

function storageSources(home: string) {
  const sources = settingSources(process.env, "storage", savedFields(home));
  const lead = leadCredential();
  for (const key of CREDENTIALS)
    if (lead !== undefined && fromEnv(key) === undefined) sources[key] = sources[lead];
  return sources;
}

const inputSchema = z.strictObject({
  kind: z.enum(["local", "s3"]),
  bucket: z.string().optional(),
  endpoint: z.string().optional(),
  region: z.string().optional(),
  accessKeyId: z.string().optional(),
  secretAccessKey: z.string().optional(),
  sessionToken: z.string().nullable().optional(),
});

function submittedText(home: string, input: unknown): string {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw invalid(parsed.error);
  const { kind, secretAccessKey, sessionToken, ...fields } = parsed.data;
  const previous = currentText(home);
  const stored = previous === null ? {} : (JSON.parse(previous) as Record<string, unknown>);
  const target = withEnvironment(fields);
  const moved = target.bucket !== stored.bucket || target.endpoint !== stored.endpoint;
  if (
    kind === "s3" &&
    moved &&
    stored.secretAccessKey !== undefined &&
    secretAccessKey === undefined &&
    !envHeld().includes("secretAccessKey")
  )
    throw new RunnerStorageSettingsError(
      "Enter the secret access key again to use a new endpoint or bucket.",
    );
  const reused = moved ? {} : stored;
  const config =
    kind === "local"
      ? { kind }
      : withEnvironment({
          ...fields,
          secretAccessKey: secretAccessKey ?? reused.secretAccessKey,
          sessionToken: sessionToken === null ? undefined : (sessionToken ?? reused.sessionToken),
        });
  const result = (kind === "local" ? schema : s3Schema).safeParse(config);
  if (!result.success) throw invalid(result.error);
  const text = JSON.stringify(result.data);
  try {
    s3From(text);
  } catch {
    throw new RunnerStorageSettingsError("The session token is not valid for S3.");
  }
  return text;
}

function invalid(error: z.ZodError) {
  if (error.issues.some((issue) => issue.message === ENDPOINT_RULE))
    return new RunnerStorageSettingsError(ENDPOINT_RULE);
  const fields = [...new Set(error.issues.map((issue) => issue.path.join(".") || "body"))];
  return new RunnerStorageSettingsError(`Invalid storage settings: ${fields.join(", ")}.`);
}

export async function saveRunnerStorageSettings(home: string, input: unknown): Promise<boolean> {
  const submitted = (input ?? {}) as Record<string, unknown>;
  const changed = envHeld()
    .filter(
      (key) =>
        submitted.kind === "local" ||
        (submitted[key] !== undefined && submitted[key] !== fromEnv(key)),
    )
    .map((key) => (fromEnv(key) === undefined ? leadCredential()! : key));
  const refusal = envSettingRefusal(process.env, "storage", changed);
  if (refusal !== null && submitted.kind === "local")
    throw new RunnerStorageEnvironmentError(refusal);
  let text: string;
  try {
    text = submittedText(home, input);
  } catch (error) {
    if (refusal !== null && error instanceof RunnerStorageSettingsError)
      throw new RunnerStorageEnvironmentError(refusal);
    throw error;
  }
  const environment = envHeld() as string[];
  const previous = savedFields(home) as Record<string, unknown>;
  const kept = Object.entries(JSON.parse(text)).filter(([key]) => !environment.includes(key));
  const held = environment.filter((key) => previous[key] !== undefined);
  const next: Record<string, unknown> = {
    ...Object.fromEntries(kept),
    ...Object.fromEntries(held.map((key) => [key, previous[key]])),
  };
  if (next.bucket !== previous.bucket || next.endpoint !== previous.endpoint)
    for (const key of CREDENTIALS) if (environment.includes(key)) delete next[key];
  const saved = JSON.stringify(next);
  if (saved !== storedText(home)) await saveStorage(home, saved);
  if (refusal !== null) throw new RunnerStorageEnvironmentError(refusal);
  return startedWith !== undefined && fingerprint(text) !== startedWith;
}

let startedWith: string | undefined;

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function fingerprint(text: string | null): string {
  const config = text === null ? { kind: "local" } : parseStorage(text);
  if ("kind" in config) return "local";
  const version = sha256([config.accessKeyId, config.secretAccessKey, config.sessionToken]);
  return sha256([config.bucket, config.endpoint, config.region, version]);
}

async function saveStorage(home: string, text: string): Promise<void> {
  if (storedSecrets() === null) configureRunnerTranscriptStorage(home, text);
  else await saveSecret(join(home, "secrets", FILE), JSON.stringify(parseStorage(text)));
}

export async function checkRunnerStorageSettings(
  home: string,
  input: unknown,
  objects: (s3: {
    client: S3Client;
    bucket: string;
  }) => RunFileObjects = createS3RunnerTranscriptObjects,
): Promise<void> {
  const text = input === undefined ? currentText(home) : submittedText(home, input);
  let s3: ReturnType<typeof s3From>;
  try {
    s3 = s3From(text);
  } catch {
    throw new RunnerStorageSettingsError(FAILURE);
  }
  if (s3 === null)
    throw new RunnerStorageSettingsError("Storage is local; there is no bucket to check.");
  const store = objects(s3);
  const key = `paws-storage-check/${randomUUID()}`;
  const bytes = new TextEncoder().encode("paws storage check");
  await store.write(key, bytes);
  let read: Uint8Array;
  try {
    read = await store.read(key);
  } finally {
    await store.delete(key);
  }
  if (!Buffer.from(read).equals(Buffer.from(bytes)))
    throw new Error("The test object read back differently from what was written.");
}

/**
 * Transcript chunks: `objects` is the S3 bucket when one is configured and the local directory
 * otherwise. `stores` lists each store that may hold a chunk.
 */
export function loadRunnerTranscriptStores(home: string, s3 = loadRunnerTranscriptS3(home)) {
  const local = createLocalRunnerTranscriptObjects(join(home, "runner-transcripts"));
  startedWith ??= fingerprint(currentText(home));
  if (s3 === null) return { objects: local, stores: [local] };
  const remote = createS3RunnerTranscriptObjects(s3);
  return { objects: remote, stores: [local, remote] };
}

export function loadRunnerTranscriptObjects(home: string) {
  return loadRunnerTranscriptStores(home).objects;
}

function parseStorage(text: string) {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error();
  return storedSchema.parse(JSON.parse(text));
}

export function configureRunnerTranscriptStorage(home: string, text: string): void {
  try {
    const config = parseStorage(text);
    withSecrets(home, true, (directory) => {
      const existing = readProtected(directory, FILE, MAX_BYTES, true);
      if (existing !== null && process.env.PAWS_SECRET_KEY)
        openSecretAt(join(directory, FILE), existing.toString("utf8"));
      else {
        const key = readProtected(directory, ".envelope-key", 32, true);
        if ((key !== null && key.length !== 32) || (existing !== null && key === null))
          throw new Error();
        if (existing !== null) decodeSecretEnvelope(FILE, existing.toString("utf8"), key!);
      }
      writeSecretFile(join(directory, FILE), JSON.stringify(config));
    });
  } catch {
    throw new Error(FAILURE);
  }
}

function cliFailed(): number {
  journalCaught(FAILURE, "runner-transcript-config.runRunnerTranscriptStorageCli", null);
  return 1;
}

export async function runRunnerTranscriptStorageCli(
  args: string[],
  home: string,
  store: (work: () => Promise<number>) => Promise<number> = (work) => work(),
): Promise<number> {
  let text: string;
  try {
    if (args.length !== 1 || args[0] !== "configure") throw new Error();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BYTES) throw new Error();
      chunks.push(bytes);
    }
    text = Buffer.concat(chunks).toString("utf8");
    parseStorage(text);
  } catch {
    return cliFailed();
  }
  return store(() =>
    saveStorage(home, text).then(() => {
      console.log("Runner transcript storage configured.");
      return 0;
    }, cliFailed),
  );
}

function withSecrets<T>(home: string, create: boolean, action: (directory: string) => T): T | null {
  let homeFd: number | null = null;
  let secretsFd: number | null = null;
  try {
    if (!isAbsolute(home)) throw new Error();
    if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
    homeFd = openDirectory(home, !create);
    if (homeFd === null) return null;
    const secrets = `/proc/self/fd/${homeFd}/secrets`;
    if (create) {
      try {
        mkdirSync(secrets, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        journalCaught(
          error,
          "runner-transcript-config.withSecrets.mkdirSync",
          null,
          "path may already exist",
        );
      }
    }
    secretsFd = openDirectory(secrets, !create);
    if (secretsFd === null) return null;
    return action(`/proc/self/fd/${secretsFd}`);
  } catch {
    throw new Error(FAILURE);
  } finally {
    if (secretsFd !== null) closeSync(secretsFd);
    if (homeFd !== null) closeSync(homeFd);
  }
}

function openDirectory(path: string, optional: boolean): number | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
      journalCaught(
        error,
        "runner-transcript-config.openDirectory.openSync",
        null,
        "optional file may be absent",
      );
      return null;
    }
    throw error;
  }
  const info = fstatSync(fd);
  if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o7777) !== 0o700) {
    closeSync(fd);
    throw new Error();
  }
  return fd;
}

function readProtected(
  directory: string,
  name: string,
  max: number,
  optional = false,
): Buffer | null {
  let fd: number | undefined;
  try {
    try {
      fd = openSync(
        join(directory, name),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") {
        journalCaught(
          error,
          "runner-transcript-config.readProtected.openSync",
          null,
          "optional file may be absent",
        );
        return null;
      }
      throw error;
    }
    const info = fstatSync(fd);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.uid !== process.getuid!() ||
      ![0o400, 0o600].includes(info.mode & 0o7777) ||
      info.size > max
    )
      throw new Error();
    const bytes = Buffer.alloc(max + 1);
    let size = 0;
    while (size <= max) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (count === 0) return bytes.subarray(0, size);
      size += count;
    }
    throw new Error();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function withoutControls(value: string): boolean {
  return [...value].every(
    (character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127,
  );
}
