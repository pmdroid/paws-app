import { createHash } from "node:crypto";
import {
  clearSyncCursorSteps,
  errorText,
  issueVmSpendSettingsSteps,
  recentIssueVmWorkspacesSteps,
  setSyncCursorSteps,
  syncCursorSteps,
  type Db,
} from "../db";
import { journal, journalCaught } from "../journal";
import {
  hasBoatCode,
  type BoatSnapshots,
  type BootstrapClock,
  type ExeDevBootstrap,
  type ExeDevTokenReader,
} from "../provisioning";
import { workspaceSecret } from "../workspace";
import { createBoatIssueVms, type IssueBoatVmAdapter, type PreparedBoatSnapshots } from "./boat";
import { createStartQueue } from "./start-queue";

export const BOAT_SNAPSHOT_JOB = "issue-vm.boat-snapshot";
export const BOAT_SNAPSHOT_EVERY_MS = 5 * 60_000;

const HOUR = 3_600_000;
const USED_WITHIN_MS = 14 * 24 * HOUR;
const RETRY_MS = 6 * HOUR;
const PLAN_RETRY_MS = 7 * 24 * HOUR;
const BUILD_MS = 20 * 60_000;
const SAVE_MS = 20 * 60_000;
const CHECK_MS = 10 * 60_000;
const SAVE_POLL_MS = 5_000;
// Why: Boat stops a build VM itself if Paws dies before deleting it.
const TTL_SECONDS = 3_600;
const KEEP = 2;
const SIZE = { cpu: 2, memoryGb: 4 };

export type BoatSnapshotOptions = {
  store: Db;
  boat: BoatSnapshots;
  adapter: IssueBoatVmAdapter;
  bootstrap: () => Promise<ExeDevBootstrap>;
  readToken: ExeDevTokenReader;
  enabled: () => boolean;
  controlPlaneUrl: string | null;
  clock?: BootstrapClock;
};

const readyCursor = (snapshot: string) => `boat-snapshot-ready:${snapshot}`;
const holdCursor = (snapshot: string) => `boat-snapshot-hold:${snapshot}`;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const SYSTEM_CLOCK: BootstrapClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function createBoatSnapshots(options: BoatSnapshotOptions) {
  const { store, boat, adapter } = options;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const ids = new Map<string, string>();
  // Security: Two Paws can share one boat account; each touches only names carrying its own origin.
  const prefix = `paws-runner-${digest(options.controlPlaneUrl ?? "").slice(0, 8)}-`;

  const name = async () => {
    const { runnerVersion, installKey } = await options.bootstrap();
    const version = (runnerVersion ?? "0").replaceAll(".", "-");
    return `${prefix}${version}-${installKey.slice(0, 8)}`;
  };

  const vms = async () => {
    const bootstrap = await options.bootstrap();
    return createBoatIssueVms({
      adapter,
      bootstrap,
      queue: createStartQueue({ startsPerMinute: 2, clock }),
      readToken: options.readToken,
      rememberedId: async (vm) => ids.get(vm) ?? null,
      remember: (vm, id) => {
        ids.set(vm, id);
      },
      clock,
    });
  };

  async function hold(snapshot: string, ms: number): Promise<void> {
    await store.transaction(function* (q) {
      yield* clearSyncCursorSteps(q, readyCursor(snapshot));
      yield* setSyncCursorSteps(q, holdCursor(snapshot), clock.now() + ms);
    });
  }

  async function discard(vm: string): Promise<void> {
    if (!ids.has(vm)) return;
    try {
      await adapter.delete(vm);
      ids.delete(vm);
    } catch (error) {
      journalCaught(error, "boat-snapshot.discard", null);
    }
  }

  async function saved(snapshot: string, signal: AbortSignal): Promise<void> {
    const deadline = clock.now() + SAVE_MS;
    for (;;) {
      signal.throwIfAborted();
      const state = await boat.snapshotState(snapshot);
      if (state === "ready") return;
      if (state !== "saving") throw new Error(`boat reports the saved snapshot as ${state}`);
      if (clock.now() >= deadline) throw new Error("boat did not finish saving the snapshot");
      await clock.sleep(SAVE_POLL_MS);
    }
  }

  async function build(snapshot: string, attempt: number, signal: AbortSignal): Promise<void> {
    const label = digest(`${snapshot}:${attempt}`).slice(0, 16);
    const source = `paws-image-${label}`;
    const trial = `paws-image-${label}-check`;
    const machines = await vms();
    const vm = { size: SIZE, ttlSeconds: TTL_SECONDS, signal };
    // Why: Failures delete the snapshot, so a finished one here is from a build Paws was stopped in.
    const finished = (await boat.snapshotState(snapshot)) === "ready";
    try {
      if (!finished) {
        await machines.installImage({
          ...vm,
          name: source,
          key: source,
          budgetMs: BUILD_MS,
          // Why: The installer only redacts this value; no enrollment exists for it.
          token: workspaceSecret(),
        });
        await boat.saveSnapshot(source, snapshot);
        await saved(snapshot, signal);
      }
    } finally {
      await discard(source);
    }
    try {
      await machines.checkImage({ ...vm, name: trial, key: trial, budgetMs: CHECK_MS, snapshot });
    } finally {
      await discard(trial);
    }
  }

  async function drop(snapshot: string): Promise<void> {
    await boat
      .deleteSnapshot(snapshot)
      .catch((error: unknown) => journalCaught(error, "boat-snapshot.drop", null));
  }

  async function prune(current: string): Promise<void> {
    const old = (await boat.listSnapshots(prefix))
      .filter((entry) => entry.name.startsWith(prefix) && entry.name !== current)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(KEEP - 1);
    for (const entry of old) {
      await store.run((q) => clearSyncCursorSteps(q, readyCursor(entry.name)));
      await boat.deleteSnapshot(entry.name);
      await store.run((q) => clearSyncCursorSteps(q, holdCursor(entry.name)));
    }
  }

  async function wanted(): Promise<boolean> {
    if (!options.enabled() || !(await options.readToken())) return false;
    return store.run(function* (q) {
      const since = clock.now() - USED_WITHIN_MS;
      const workspaces = yield* recentIssueVmWorkspacesSteps(q, { provider: "boat", since });
      for (const id of workspaces) {
        const settings = yield* issueVmSpendSettingsSteps(q, id);
        if (!settings?.snapshots.boat) return true;
      }
      return false;
    });
  }

  async function run(signal: AbortSignal): Promise<void> {
    if (!(await wanted())) return;
    const snapshot = await name();
    const state = await store.run(function* (q) {
      return {
        ready: yield* syncCursorSteps(q, readyCursor(snapshot)),
        hold: yield* syncCursorSteps(q, holdCursor(snapshot)),
      };
    });
    if (state.ready !== null || (state.hold ?? 0) > clock.now()) return;
    const began = clock.now();
    try {
      await build(snapshot, state.hold ?? 0, signal);
      signal.throwIfAborted();
    } catch (error) {
      const wait = signal.aborted
        ? 0
        : hasBoatCode(error, "plan_required")
          ? PLAN_RETRY_MS
          : RETRY_MS;
      await hold(snapshot, wait);
      if (!signal.aborted) await drop(snapshot);
      journal(
        `boat_snapshot_failed snapshot=${snapshot} retry_in_ms=${wait} error=${JSON.stringify(errorText(error))}`,
      );
      return;
    }
    await store.transaction(function* (q) {
      yield* clearSyncCursorSteps(q, holdCursor(snapshot));
      yield* setSyncCursorSteps(q, readyCursor(snapshot), clock.now());
    });
    journal(`boat_snapshot_ready snapshot=${snapshot} ms=${clock.now() - began}`);
    await prune(snapshot).catch((error: unknown) =>
      journalCaught(error, "boat-snapshot.prune", null),
    );
  }

  const prepared: PreparedBoatSnapshots = {
    async find() {
      if (!options.enabled()) return null;
      try {
        const snapshot = await name();
        const ready = await store.run((q) => syncCursorSteps(q, readyCursor(snapshot)));
        return ready === null ? null : snapshot;
      } catch (error) {
        journalCaught(error, "boat-snapshot.find", null);
        return null;
      }
    },
    async reject(snapshot, reason) {
      await hold(snapshot, RETRY_MS);
      await drop(snapshot);
      journal(`boat_snapshot_rejected snapshot=${snapshot} error=${JSON.stringify(reason)}`);
    },
  };

  return { prepared, run, vmId: (vm: string) => ids.get(vm) ?? null };
}
