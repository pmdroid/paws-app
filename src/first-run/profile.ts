import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadEnv, type EnvSource } from "../config";
import { claimSettingSteps, knownWorkspaceModeSteps, type Db } from "../db";

const teamOrigin = z
  .string()
  .max(250)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname.includes(".") &&
      url.origin === value.replace(/\/$/, "")
    );
  }, "Enter an HTTPS origin without a path.")
  .transform((value) => new URL(value).origin);
export const draft = z.discriminatedUnion("access", [
  z.strictObject({ access: z.literal("local"), preset: z.enum(["local", "host", "tracker"]) }),
  z.strictObject({
    access: z.literal("team"),
    preset: z.enum(["host", "tracker"]),
    origin: teamOrigin,
  }),
]);
const profile = z.strictObject({ version: z.literal(1), operationId: z.uuid(), settings: draft });
export type Profile = z.infer<typeof profile>;
const NAME = "first-run.json";
export const LINK = "first-run.link";

export function readProfile(home: string) {
  try {
    return profile.parse(JSON.parse(readFileSync(join(home, NAME), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      "Paws cannot read its first-run settings. Restore first-run.json before starting.",
      { cause: error },
    );
  }
}

/* Invariant: Refuse any prior home, even an unreadable or half-created database. The binary can extract its own cache before this check. */
export function freshHome(source: EnvSource) {
  const { home, port, host } = loadEnv(source);
  const managed = Object.keys(source).filter(
    (key) =>
      key.startsWith("PAWS_") &&
      source[key] !== undefined &&
      !["PAWS_BROWSER_SETUP", "PAWS_HOME", "PAWS_PORT", "PAWS_HOST"].includes(key),
  );
  if (managed.length || host !== "127.0.0.1" || port === 0)
    throw new Error(
      "Browser setup needs an unconfigured local installation. Use your existing deployment settings.",
    );
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const stat = lstatSync(home);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Paws needs its own private home directory.");
  if (readdirSync(home).some((entry) => entry !== "cache" && entry !== LINK))
    throw new Error("Paws data already exists. Start normally or use setup-link for recovery.");
  return { home, port };
}

export function saveProfile(source: EnvSource, selection: Profile) {
  const { home } = freshHome(source);
  const staging = join(home, ".first-run-" + crypto.randomUUID());
  const file = openSync(staging, "wx", 0o600);
  try {
    writeFileSync(file, JSON.stringify(profile.parse(selection)));
    fsyncSync(file);
    // link is exclusive. An existing decision survives even if another process also approved setup.
    linkSync(staging, join(home, NAME));
  } finally {
    closeSync(file);
    rmSync(staging, { force: true });
  }
}

export function deploymentSettings(source: EnvSource) {
  const selected = readProfile(loadEnv(source).home)?.settings;
  if (!selected) return source;
  const defaults: EnvSource =
    selected.access === "local"
      ? { PAWS_SIGN_IN: "local" }
      : {
          PAWS_SIGN_IN: "github",
          PAWS_PUBLIC_DASHBOARD: "1",
          PAWS_PUBLIC_TLS: "proxy",
          PAWS_PUBLIC_URL: selected.origin,
        };
  return { ...defaults, ...source };
}

export async function seedPreset(store: Db, home: string) {
  const selection = readProfile(home);
  if (!selection) return;
  await store.transaction(function* (q) {
    if ((yield* knownWorkspaceModeSteps(q)) === null)
      yield* claimSettingSteps(q, "initial-setup-preset", selection.settings.preset, Date.now());
  });
}
