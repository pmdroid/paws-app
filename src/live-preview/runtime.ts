import { directPreviewUrl, isPrivateAddress } from "../network";
import type { NetworkRunnerHost, NetworkPreview, NetworkAddresses } from "../plugins";
import { runnerNetwork, type NetworkLoader } from "./network";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalCaught } from "../journal";
import {
  LIVE_PREVIEW_TIME_LIMIT_MINUTES,
  livePreviewSecretName,
  type LivePreviewStopReason,
  type RunnerLivePreview,
  type RunnerPreviewEvent,
} from "../runner-protocol";

export interface PreviewProcess {
  pid: number;
  exited: Promise<void>;
  kill(): void;
}

export type PreviewNetwork = {
  address?: string;
  binary?: string;
  addresses?: readonly NetworkAddresses[];
  preview?: (runner: NetworkRunnerHost) => NetworkPreview;
};
export interface LivePreviewSystem extends NetworkRunnerHost {
  spawn(command: string, options: { cwd: string; env: Record<string, string> }): PreviewProcess;
  answers(port: number, address?: string): Promise<boolean>;
  listeners(port: number, candidates: ReadonlySet<number>): Promise<(number | null)[]>;
  tree(pid: number): Promise<ReadonlySet<number>>;

  claimSlot(): Promise<{ slot: number; release(): void } | null>;

  warm(url: string, signal: AbortSignal): Promise<boolean>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

export interface LivePreview {
  service: string;
  url: string;
  stop(reason: LivePreviewStopReason): Promise<void>;
  stopped: Promise<LivePreviewStopReason>;
}

export function livePreviewEnv(
  preview: RunnerLivePreview,
  path: string,
  home: string,
): Record<string, string> {
  const fixtures = Object.entries(preview.fixtures ?? {}).filter(
    ([name]) => !livePreviewSecretName(name),
  );
  return {
    ...Object.fromEntries(fixtures),
    PATH: path,
    HOME: home,
    LANG: "C.UTF-8",
    HOST: "127.0.0.1",
    PORT: String(preview.port),
  };
}

class PreviewFailure extends Error {}
class PreviewCancelled extends Error {}

export async function startLivePreview(input: {
  preview: RunnerLivePreview;
  secretEnv?: Record<string, string>;
  runner: string;
  worktree: string;
  signal?: AbortSignal;
  path: string;
  system: LivePreviewSystem;
  network?: PreviewNetwork;
  loadNetwork?: NetworkLoader;
  emit(event: RunnerPreviewEvent): void;
  readyTimeoutMs?: number;
  pollMs?: number;
  timeLimitMs?: number;
}): Promise<LivePreview | null> {
  const { preview, system, emit } = input;
  const readyTimeoutMs = input.readyTimeoutMs ?? 120_000;
  const pollMs = input.pollMs ?? 500;
  const signal = input.signal ?? new AbortController().signal;
  const namespace = input.runner.toLowerCase();
  const refuse = (message: string) => {
    emit({ type: "preview", state: "stopped", reason: "failed", message });
    return null;
  };
  if (!/^[a-z0-9]{1,40}$/.test(namespace))
    return refuse("The runner ID can't name a preview service.");
  if (signal.aborted) return null;
  const claim = await system.claimSlot();
  if (!claim) return refuse("Every preview service on this runner is in use.");
  const service = `paws-preview-${namespace}-${claim.slot}`;
  const home = mkdtempSync(join(tmpdir(), "paws-preview-"));
  let child: PreviewProcess | undefined;
  let served = false;
  let hook: NetworkPreview | undefined;
  const teardown = async () => {
    child?.kill();
    if (served && hook)
      await hook
        .stop(service)
        .catch((error: unknown) => journalCaught(error, "live-preview.teardown.clear", null));
    rmSync(home, { recursive: true, force: true });
    claim.release();
  };
  emit({ type: "preview", state: "starting", service });
  let url: string;
  try {
    const network = input.network ?? (await runnerNetwork(input.loadNetwork));
    hook = network.preview?.({
      freePort: (slot, used) => system.freePort(slot, used),
      run: (binary, args) => {
        if (binary !== network.binary) throw new PreviewFailure("Unexpected network binary.");
        return system.run(binary, args);
      },
    });
    const address = hook ? "127.0.0.1" : (network.address ?? "127.0.0.1");
    if (!isPrivateAddress(address, network.addresses) || ["0.0.0.0", "::"].includes(address))
      throw new PreviewFailure(
        "The runner address is not on a private network you listed. Preview access is limited to loopback.",
      );
    const started = system.spawn(preview.command, {
      cwd: input.worktree,
      env: { ...input.secretEnv, ...livePreviewEnv(preview, input.path, home), HOST: address },
    });
    child = started;
    let exited = false;
    void started.exited.then(() => (exited = true));
    const deadline = system.now() + readyTimeoutMs;
    const live = () => {
      if (signal.aborted) throw new PreviewCancelled();
    };
    const until = async (check: () => Promise<boolean>, timeout: string) => {
      while ((live(), !(await check()))) {
        live();
        if (exited) throw new PreviewFailure("The preview command exited before it was ready.");
        if (system.now() >= deadline) throw new PreviewFailure(timeout);
        await system.sleep(pollMs, signal).catch(live);
      }
    };
    await until(
      () => system.answers(preview.port, address),
      `Nothing answered on port ${preview.port} in time.`,
    );
    const tree = await system.tree(started.pid);
    const owners = await system.listeners(preview.port, tree);
    if (!owners.length || owners.some((pid) => pid === null || !tree.has(pid)))
      throw new PreviewFailure(
        `Port ${preview.port} is held by a process the preview command did not start.`,
      );
    live();
    if (hook) {
      const opened = await hook.expose({
        service,
        port: preview.port,
        path: preview.path,
        expose: preview.expose ?? "node_port",
        slot: claim.slot,
      });
      url = opened.url;
      served = true;
      const parsed = URL.parse(url);
      if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password)
        throw new PreviewFailure("Invalid network preview URL.");
    } else {
      url = directPreviewUrl({ address, port: preview.port, path: preview.path });
    }
    live();

    await until(() => system.warm(url, signal), `${url} did not answer in time.`);
  } catch (error) {
    await teardown();
    if (error instanceof PreviewCancelled || signal.aborted) {
      emit({ type: "preview", state: "stopped", service, reason: "run_ended" });
      return null;
    }
    emit({
      type: "preview",
      state: "stopped",
      service,
      reason: "failed",
      message:
        error instanceof PreviewFailure
          ? error.message
          : `The preview could not start: ${String(error).slice(0, 900)}`,
    });
    return null;
  }
  emit({ type: "preview", state: "ready", service, url });
  let resolve!: (reason: LivePreviewStopReason) => void;
  const stopped = new Promise<LivePreviewStopReason>((done) => (resolve = done));
  let ending: Promise<void> | undefined;
  const stop = (reason: LivePreviewStopReason) =>
    (ending ??= (async () => {
      clearTimeout(timer);
      await teardown();
      emit({ type: "preview", state: "stopped", service, reason });
      resolve(reason);
    })());
  const timer = setTimeout(
    () => void stop("time_limit"),
    input.timeLimitMs ?? (preview.timeLimitMinutes ?? LIVE_PREVIEW_TIME_LIMIT_MINUTES) * 60_000,
  );
  void child!.exited.then(() => stop("exited"));
  return { service, url, stop, stopped };
}
