import { normalizeFailure } from "../core";
import { journal } from "../journal";

export const STARTUP_PAUSE_ITEMS = 3;
export const STARTUP_PAUSE_WINDOW_MS = 30 * 60_000;
export const STARTUP_PROBE_EVERY_MS = 30 * 60_000;

type Failure = { itemId: string; signature: string; at: number };
type Pause = {
  repository: string;
  message: string;
  since: number;
  probe: string | null;
  probeAt: number;
};

export function startupPauseLine(message: string): string {
  return `Paused: ${message}. ${STARTUP_PAUSE_ITEMS} items failed to start in ${STARTUP_PAUSE_WINDOW_MS / 60_000} minutes; Paws tries one again every ${STARTUP_PROBE_EVERY_MS / 60_000} minutes.`;
}

function shown(message: string): string {
  const line = (message.trim().split("\n")[0] ?? "").replace(/[.\s]+$/, "");
  return line.length > 300 ? `${line.slice(0, 299)}…` : line || "the agent did not start";
}

export class StartupPauses {
  private readonly failures = new Map<string, Failure[]>();
  private readonly pauses = new Map<string, Pause>();

  failed(input: { repository: string; itemId: string; message: string; at: number }): void {
    const key = input.repository.toLowerCase();
    const pause = this.pauses.get(key);
    if (pause) {
      if (pause.probe !== input.itemId) return;
      pause.probe = null;
      pause.probeAt = input.at + STARTUP_PROBE_EVERY_MS;
      return;
    }
    const signature = normalizeFailure(input.message);
    const recent = (this.failures.get(key) ?? []).filter(
      (failure) => input.at - failure.at < STARTUP_PAUSE_WINDOW_MS,
    );
    recent.push({ itemId: input.itemId, signature, at: input.at });
    const items = new Set(
      recent.filter((failure) => failure.signature === signature).map((failure) => failure.itemId),
    );
    if (items.size < STARTUP_PAUSE_ITEMS) {
      this.failures.set(key, recent);
      return;
    }
    this.failures.delete(key);
    this.pauses.set(key, {
      repository: input.repository,
      message: shown(input.message),
      since: input.at,
      probe: null,
      probeAt: input.at + STARTUP_PROBE_EVERY_MS,
    });
    journal(
      `startup pause ${input.repository}: ${items.size} items failed to start with "${signature}"`,
    );
  }

  hold(repository: string, itemId: string, now: number): string | null {
    const pause = this.pauses.get(repository.toLowerCase());
    if (!pause || pause.probe === itemId) return null;
    if (pause.probe !== null || now < pause.probeAt) return startupPauseLine(pause.message);
    pause.probe = itemId;
    pause.probeAt = now + STARTUP_PROBE_EVERY_MS;
    return null;
  }

  keep(live: ReadonlySet<string>): void {
    for (const pause of this.pauses.values())
      if (pause.probe !== null && !live.has(pause.probe)) pause.probe = null;
  }

  list(): { repository: string; line: string; since: number }[] {
    return [...this.pauses.values()].map((pause) => ({
      repository: pause.repository,
      line: startupPauseLine(pause.message),
      since: pause.since,
    }));
  }

  started(itemId: string): void {
    for (const [key, pause] of this.pauses)
      if (pause.probe === itemId) this.lift(key, `probe ${itemId} started`);
  }

  mainMoved(repository: string): void {
    this.failures.delete(repository.toLowerCase());
    this.lift(repository.toLowerCase(), "main moved");
  }

  private lift(key: string, why: string): void {
    const pause = this.pauses.get(key);
    if (!pause) return;
    this.pauses.delete(key);
    journal(`startup pause ${pause.repository} lifted: ${why}`);
  }
}
