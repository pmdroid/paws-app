import type { HostAnswer, HostCall, HostConnection, HostRepository } from "../plugins";
import { journalCaught } from "../journal";

const STALE_MS = 10 * 60_000;
const HOLD_MS = 5 * 60_000;

type Listing = { repositories: { repository: string; private: boolean }[]; refreshedAt: number };
type Entry = {
  connection: HostConnection;
  listing?: Listing;
  loading?: Promise<Listing | null>;
  hold?: { until: number; message: string };
};

export type InstallationRepositoryCache = ReturnType<typeof createInstallationRepositoryCache>;

/* Invariant: What the code host lists for a connection. Connections to the same account share it. */
export function createInstallationRepositoryCache(options: {
  read: (
    connection: HostConnection,
    call: HostCall,
  ) => Promise<HostAnswer<readonly HostRepository[]>>;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  const keyOf = ({ details }: HostConnection) => JSON.stringify(details);
  const stale = (entry: Entry) => !entry.listing || now() - entry.listing.refreshedAt >= STALE_MS;
  const held = (entry: Entry) => (entry.hold && now() < entry.hold.until ? entry.hold : null);
  async function read(entry: Entry, latest: () => boolean): Promise<Listing | null> {
    const answer = await options.read(entry.connection, { signal: AbortSignal.timeout(10_000) });
    if (answer.state === "ready") {
      const repositories = answer.value
        .map((found) => ({ repository: found.id.toLowerCase(), private: found.private }))
        .sort((a, b) => a.repository.localeCompare(b.repository));
      const listing = { repositories, refreshedAt: now() };
      if (latest()) entry.listing = listing;
      return listing;
    }
    const key = keyOf(entry.connection);
    const shown = latest() && entries.get(key) === entry;
    if (answer.state === "refused") {
      if (shown) entries.delete(key);
      return null;
    }
    if (shown) entry.hold = { until: answer.retryAt ?? now() + HOLD_MS, message: answer.message };
    throw new Error(answer.message);
  }
  function load(entry: Entry, force = false): Promise<Listing | null> {
    const hold = held(entry);
    if (hold) return Promise.reject(new Error(hold.message));
    if (entry.loading && !force) return entry.loading;
    const loading: Promise<Listing | null> = read(entry, () => entry.loading === loading).finally(
      () => {
        if (entry.loading === loading) entry.loading = undefined;
      },
    );
    entry.loading = loading;
    return loading;
  }
  async function background(entry: Entry, force = false) {
    if (held(entry)) return;
    await load(entry, force).catch((caught: unknown) =>
      journalCaught(caught, "github-installation-cache.load", null, "the cached list stays"),
    );
  }
  return {
    /* Invariant: Null when the host refuses this connection, so it has to be made again. */
    list(connection: HostConnection): Promise<Listing | null> {
      const key = keyOf(connection);
      const entry = entries.get(key) ?? { connection };
      entries.set(key, Object.assign(entry, { connection }));
      if (!entry.listing) return load(entry);
      if (stale(entry)) void background(entry);
      return Promise.resolve(entry.listing);
    },
    async refresh(connection: HostConnection) {
      const entry = entries.get(keyOf(connection));
      if (entry) await background(entry, true);
    },
    sweep() {
      return Promise.all([...entries.values()].filter(stale).map((entry) => background(entry)));
    },
  };
}
