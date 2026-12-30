import { join } from "node:path";
import {
  readSecretSteps,
  SecretConflictError,
  secretVersionsSteps,
  writeSecretSteps,
  type Db,
} from "../db";
import { journalCaught } from "../journal";
import { openSecretAt, storedSecrets, useSecretTable } from "./files";

const REFRESH_MS = 10_000;

export async function useDatabaseSecrets(
  store: Db,
  dir: string,
  options: { files?: readonly string[]; refreshMs?: number } = {},
): Promise<{ close(): Promise<void> }> {
  const rows = new Map<string, string>();
  const versions = new Map<string, number>();
  const remember = (name: string, read: { value: string | null; version: number } | null) => {
    if (read === null || read.version < (versions.get(name) ?? 0)) return;
    versions.set(name, read.version);
    if (read.value === null) rows.delete(name);
    else rows.set(name, read.value);
  };
  const reread = async (name: string) =>
    remember(name, await store.run((q) => readSecretSteps(q, name)));
  let refreshing: Promise<void> | null = null;
  const refresh = () =>
    (refreshing ??= (async () => {
      for (const row of await store.run(secretVersionsSteps))
        if (versions.get(row.name) !== row.version) await reread(row.name);
    })().finally(() => {
      refreshing = null;
    }));
  await refresh();
  const put = async (name: string, ciphertext: string | null, exclusive: boolean) => {
    /* Invariant: saveSecret checks the cache before queuing, but two requests can arrive before
     * either commits. Recheck when the serialized write actually runs.
     */
    if (exclusive && rows.has(name)) throw new Error("Paws credential file already exists.");
    try {
      const expected = versions.get(name) ?? null;
      const version = await store.run((q) => writeSecretSteps(q, name, ciphertext, expected));
      remember(name, { value: ciphertext, version });
    } catch (error) {
      if (!(error instanceof SecretConflictError)) throw error;
      await reread(name);
      if (exclusive) throw new Error("Paws credential file already exists.", { cause: error });
      throw error;
    }
  };
  let writes: Promise<unknown> = Promise.resolve();
  useSecretTable({
    dir,
    rows,
    files: new Set(options.files),
    write(name, ciphertext, exclusive) {
      const written = writes.then(() => put(name, ciphertext, exclusive));
      writes = written.catch(() => undefined);
      return written;
    },
    refresh,
  });
  const timer = setInterval(
    () =>
      void refresh().catch((error: unknown) =>
        journalCaught(error, "credentials.refreshSecrets", null),
      ),
    options.refreshMs ?? REFRESH_MS,
  );
  timer.unref();
  return {
    close: async () => {
      clearInterval(timer);
      useSecretTable(null);
    },
  };
}

export function checkSecrets(dir: string) {
  const rows = storedSecrets() ?? [];
  const failed = rows.filter((row) => {
    try {
      openSecretAt(join(dir, row.name), row.ciphertext);
      return false;
    } catch {
      return true;
    }
  });
  return { count: rows.length, failed: failed.map((row) => row.name) };
}
