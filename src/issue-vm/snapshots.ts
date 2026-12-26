import { createHash } from "node:crypto";
import {
  clearSyncCursorSteps,
  deleteSettingSteps,
  readSetting,
  readSettingSectionsSteps,
  updateSetting,
  issueVmSpendSettingsSteps,
  recentIssueVmWorkspacesSteps,
  setSyncCursorSteps,
  syncCursorNamesSteps,
  syncCursorSteps,
  type Db,
} from "../db";
import { readVmPluginOptions } from "../config";
import { journal } from "../journal";
import { type BootstrapClock, type RunnerBootstrap, type VmTokenReader } from "../provisioning";
import { workspaceSecret } from "../workspace";
import type { VmProviderPlugin } from "../plugins";
import { createRemoteVmLifecycle, type PreparedSnapshots } from "./boat";
import { createStartQueue } from "./start-queue";

export const BOAT_SNAPSHOT_JOB = "issue-vm.boat-snapshot";
export const BOAT_SNAPSHOT_EVERY_MS = 5 * 60_000;

const HOUR = 3_600_000;
const USED_WITHIN_MS = 14 * 24 * HOUR;
const RETRY_MS = 6 * HOUR;
const PLAN_RETRY_MS = 7 * 24 * HOUR;
const BUILD_MS = 30 * 60_000;
const SAVE_MS = 20 * 60_000;
const CHECK_MS = 10 * 60_000;
const SAVE_POLL_MS = 5_000;
// Why: The provider stops a build VM itself if Paws dies before deleting it.
const TTL_SECONDS = 3_600;
const KEEP = 2;
const SIZE = { cpu: 2, memoryGb: 4 };

type ImageOptions = Readonly<Record<string, string | boolean>>;

type SnapshotOptions = {
  store: Db;
  startupVmOptions?: unknown;
  plugin: VmProviderPlugin;
  bootstrap: () => Promise<RunnerBootstrap>;
  agents?: () => string | null;
  readToken: VmTokenReader;
  enabled: () => boolean;
  controlPlaneUrl: string | null;
  clock?: BootstrapClock;
};

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const SYSTEM_CLOCK: BootstrapClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function createVmSnapshots(options: SnapshotOptions) {
  const { store, plugin } = options;
  if (!plugin.capabilities.snapshot || !options.controlPlaneUrl) return null;
  // Invariant: Build and trial VMs have no workspace reservation for lifetime charges.
  if (plugin.catalogue.billedWhile !== "awake") return null;
  const {
    snapshots,
    adapter,
    runnerBootstrap,
    definition: { name: provider },
  } = plugin;
  if (!snapshots || runnerBootstrap?.kind !== "remote-exec" || !adapter.verifyInbound) return null;
  const api = snapshots;
  const readyCursor = (snapshot: string) => `${provider}-snapshot-ready:${snapshot}`;
  const holdCursor = (snapshot: string) => `${provider}-snapshot-hold:${snapshot}`;
  const clock = options.clock ?? SYSTEM_CLOCK;
  const ids = new Map<string, string>();
  // Security: Two installations can share an account. Preserve Boat's existing origin hash.
  const origin = options.controlPlaneUrl;
  const scope = provider === "boat" ? origin : `${provider}:${origin}`;
  const prefix = `paws-runner-${digest(scope).slice(0, 8)}-`;

  const idKey = (vm: string) =>
    `${provider}-snapshot-vm:${prefix}${vm.endsWith("-check") ? "trial" : "source"}`;
  const names = async (values: ImageOptions = {}) => {
    const { runnerVersion, installKey } = await options.bootstrap();
    const version = (runnerVersion ?? "0").replaceAll(".", "-");
    // Invariant: Keep existing Boat names. A different provider configuration must never reuse this image.
    const fields = Object.keys(values)
      .filter((key) => key !== "snapshot" && key !== "prepareSnapshot")
      .sort()
      .map((key) => [key, values[key]]);
    const key = fields.length ? digest(JSON.stringify([installKey, fields])) : installKey;
    const base = `${prefix}${version}-${key.slice(0, 8)}`;
    const agents = options.agents?.() ?? null;
    return { base, agents, name: agents ? `${base}-${digest(agents).slice(0, 8)}` : base };
  };

  const vms = async (values: ImageOptions) => {
    const bootstrap = await options.bootstrap();
    return createRemoteVmLifecycle({
      provider,
      strategy: runnerBootstrap,
      ...(Object.keys(values).length ? { imageOptions: values } : {}),
      sleep: plugin.capabilities.sleep,
      adapter,
      bootstrap,
      queue: createStartQueue({ startsPerMinute: 2, clock }),
      readToken: options.readToken,
      rememberedId: async (vm) => ids.get(vm) ?? null,
      remember: (vm, id) => {
        ids.set(vm, id);
        return updateSetting(store, idKey(vm), () => `${vm}:${id}`, clock.now());
      },
      clock,
    }).images;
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
      await store.run((q) => deleteSettingSteps(q, idKey(vm)));
      ids.delete(vm);
    } catch {
      journal(`${provider}_snapshot_discard_failed`);
    }
  }

  async function saved(snapshot: string, signal: AbortSignal): Promise<void> {
    const deadline = clock.now() + SAVE_MS;
    for (;;) {
      signal.throwIfAborted();
      const state = await api.snapshotState(snapshot);
      if (state === "ready") return;
      if (state !== "saving") throw new Error(`${provider} reports the saved snapshot as ${state}`);
      if (clock.now() >= deadline)
        throw new Error(`${provider} did not finish saving the snapshot`);
      await clock.sleep(SAVE_POLL_MS);
    }
  }

  async function build(
    snapshot: string,
    source: string,
    values: ImageOptions,
    agents: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    const trial = `${source}-check`;
    const machines = await vms(values);
    const vm = { size: SIZE, ttlSeconds: TTL_SECONDS, signal };
    // Why: Failures delete the snapshot, so a finished one here is from a build Paws was stopped in.
    try {
      const state = await api.snapshotState(snapshot);
      if (state === "saving") await saved(snapshot, signal);
      else if (state !== "ready") {
        await machines.installImage({
          ...vm,
          name: source,
          key: source,
          budgetMs: BUILD_MS,
          // Why: The installer only redacts this value; no enrollment exists for it.
          token: workspaceSecret(),
          agents,
        });
        await api.saveSnapshot(source, snapshot);
        await saved(snapshot, signal);
      }
    } finally {
      await discard(source);
    }
    try {
      await machines.checkImage({ ...vm, name: trial, key: trial, budgetMs: CHECK_MS, snapshot });
      signal.throwIfAborted();
      // Why: Commit before deleting the trial so a restart cannot reuse a deleted VM's create key.
      await store.transaction(function* (q) {
        yield* clearSyncCursorSteps(q, holdCursor(snapshot));
        yield* setSyncCursorSteps(q, readyCursor(snapshot), clock.now());
      });
    } finally {
      await discard(trial);
    }
  }

  async function drop(snapshot: string): Promise<void> {
    await api.deleteSnapshot(snapshot).catch(() => journal(`${provider}_snapshot_drop_failed`));
  }

  async function prune(current: string): Promise<void> {
    const old = (await api.listSnapshots(prefix))
      .filter((entry) => entry.name.startsWith(prefix) && entry.name !== current)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(KEEP - 1);
    for (const entry of old) {
      await store.run((q) => clearSyncCursorSteps(q, readyCursor(entry.name)));
      await api.deleteSnapshot(entry.name);
      await store.run((q) => clearSyncCursorSteps(q, holdCursor(entry.name)));
    }
  }

  async function wanted(): Promise<ImageOptions | null> {
    if (!options.enabled() || !(await options.readToken())) return null;
    return store.run(function* (q) {
      const since = clock.now() - USED_WITHIN_MS;
      const workspaces = yield* recentIssueVmWorkspacesSteps(q, { provider, since });
      const spec = plugin.definition.vm?.settings;
      const sections = spec?.restartRequired
        ? { vm_options: options.startupVmOptions }
        : spec
          ? yield* readSettingSectionsSteps(q, ["vm_options"])
          : {};
      for (const id of workspaces) {
        const values = spec ? readVmPluginOptions(sections, provider, spec, id) : {};
        if (
          values.snapshot ||
          values.prepareSnapshot === false ||
          spec?.fields.some((field) => field.required && !Object.hasOwn(values, field.id))
        )
          continue;
        const settings = yield* issueVmSpendSettingsSteps(q, id);
        if (!settings?.snapshots[provider]) return values;
      }
      return null;
    });
  }

  async function restore(source: string, reuse: boolean) {
    let clean = true;
    // Invariant: Restore only this installation's allocated IDs. Finish cleanup before reusing a slot.
    for (const vm of [source, `${source}-check`]) {
      const recorded = await readSetting(store, idKey(vm));
      const [, previous, id] =
        /^(paws-image-[a-f0-9]{16}(?:-check)?):(.+)$/.exec(recorded ?? "") ?? [];
      if (!previous || !id) continue;
      ids.set(previous, id);
      if (previous !== vm || !reuse) {
        await discard(previous);
        if (ids.has(previous)) clean = false;
      }
    }
    return clean;
  }

  async function run(signal: AbortSignal): Promise<void> {
    const values = await wanted();
    if (!values) {
      if (await options.readToken()) await restore("unused", false);
      return;
    }
    const read = (snapshot: string) =>
      store.run(function* (q) {
        return {
          ready: yield* syncCursorSteps(q, readyCursor(snapshot)),
          hold: yield* syncCursorSteps(q, holdCursor(snapshot)),
        };
      });
    const { base, ...full } = await names(values);
    let { name: snapshot, agents } = full;
    let state = await read(snapshot);
    // Why: An agent that can't be installed must not leave new VMs without any snapshot.
    if (agents && (state.hold ?? 0) > clock.now() && !(await prepared.find(values))) {
      [snapshot, agents] = [base, null];
      state = await read(base);
    }
    const source = `paws-image-${digest(`${snapshot}:${state.hold ?? 0}`).slice(0, 16)}`;
    if (!(await restore(source, state.ready === null))) return;
    if (state.ready !== null || (state.hold ?? 0) > clock.now()) return;
    const began = clock.now();
    try {
      await build(snapshot, source, values, agents, signal);
    } catch (error) {
      const wait = signal.aborted ? 0 : api.isPlanRefusal(error) ? PLAN_RETRY_MS : RETRY_MS;
      await hold(snapshot, wait);
      if (!signal.aborted) await drop(snapshot);
      journal(`${provider}_snapshot_failed snapshot=${snapshot} retry_in_ms=${wait}`);
      return;
    }
    journal(`${provider}_snapshot_ready snapshot=${snapshot} ms=${clock.now() - began}`);
    await prune(snapshot).catch(() => journal(`${provider}_snapshot_prune_failed`));
  }

  const prepared: PreparedSnapshots = {
    async find(values) {
      if (!options.enabled()) return null;
      try {
        const { base, name } = await names(values);
        const ready = await store.run((q) => syncCursorNamesSteps(q, readyCursor(base)));
        const usable = ready.map((cursor) => cursor.slice(readyCursor("").length));
        // Why: An older list of agents still saves time. The runner installs what is missing.
        return usable.find((entry) => entry === name) ?? usable[0] ?? null;
      } catch {
        journal(`${provider}_snapshot_find_failed`);
        return null;
      }
    },
    async reject(snapshot) {
      if (!snapshot.startsWith(prefix)) return;
      await hold(snapshot, RETRY_MS);
      await drop(snapshot);
      journal(`${provider}_snapshot_rejected snapshot=${snapshot}`);
    },
  };

  return { prepared, run, vmId: (vm: string) => ids.get(vm) ?? null };
}
