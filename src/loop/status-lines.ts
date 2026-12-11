import {
  getLinearSessionGenerationSteps,
  getWorkItemSteps,
  lastOutboxSequenceSteps,
  linearSessionClosedSteps,
  type Q,
  type Steps,
} from "../db";
import { findOpenQuestionSteps } from "../questions";
import { WAIT_KEEPALIVE_MS } from "../scheduler";
import { hasPublishedPullRequestSteps } from "./activity-policy";

export type StatusWait =
  | { phase: "recheck"; head: string; message: string }
  | { phase: "closeout"; head: string; steps: readonly string[] }
  | { phase: "merge"; head: string; pullNumber: number; message: string };

const STATUS_LINE_LIMIT = 8;
const LAST_LINE = "No more updates on this head until something changes.";

export function statusLine(wait: StatusWait, minutes: number, n: number): string {
  const head = wait.head.slice(0, 7);
  const line =
    wait.phase === "recheck"
      ? `Checking ${head} again after review fixes: waiting for CI for ${minutes} min. ${wait.message}`
      : wait.phase === "closeout"
        ? `Closeout is checking ${head} for ${minutes} min: ${wait.steps.join(", ")} still running.`
        : `Merging #${wait.pullNumber}: waiting for CI on ${head} for ${minutes} min. ${wait.message}`;
  return n === STATUS_LINE_LIMIT ? `${line.trim()} ${LAST_LINE}` : line.trim();
}

export function* statusLineSteps(
  q: Q,
  itemId: string,
  wait: StatusWait,
  since: number,
  now: number,
): Steps<{ key: string; body: string } | "skip" | "end"> {
  const item = yield* getWorkItemSteps(q, itemId);
  const state = wait.phase === "merge" ? "merge_queue" : "verifying";
  const sessionId = item?.sessionKey;
  if (!item || item.state !== state || item.cancelRequested || !sessionId) return "end";
  if (wait.phase === "closeout" && wait.steps.length === 0) return "skip";
  if ((yield* findOpenQuestionSteps(q, sessionId)) !== null) return "skip";
  const generation = yield* getLinearSessionGenerationSteps(q, sessionId);
  if (
    !(yield* hasPublishedPullRequestSteps(q, sessionId, generation)) ||
    (yield* linearSessionClosedSteps(q, sessionId, generation))
  )
    return "skip";
  const prefix = `status:${generation}:${itemId}:${wait.head.slice(0, 7)}:`;
  const n = (yield* lastOutboxSequenceSteps(q, prefix)) + 1;
  if (n > STATUS_LINE_LIMIT) return "end";
  const minutes = Math.floor((now - since) / 60_000);
  return { key: `${prefix}${n}`, body: statusLine(wait, minutes, n) };
}

type Waiting = { wait: StatusWait; since: number; timer: ReturnType<typeof setInterval> };

export class StatusLines {
  private readonly waits = new Map<string, Waiting>();

  constructor(
    private readonly now: () => number,
    private readonly post: (itemId: string, wait: StatusWait, since: number) => Promise<boolean>,
  ) {}

  note(itemId: string, wait: StatusWait | null): void {
    const current = this.waits.get(itemId);
    if (wait && current?.wait.head === wait.head) {
      current.wait = wait;
      return;
    }
    this.end(itemId);
    if (!wait) return;
    const timer = setInterval(() => {
      const entry = this.waits.get(itemId);
      if (entry?.timer !== timer) return;
      const stop = () => {
        if (this.waits.get(itemId)?.timer === timer) this.end(itemId);
      };
      void this.post(itemId, entry.wait, entry.since).then((more) => {
        if (!more) stop();
      }, stop);
    }, WAIT_KEEPALIVE_MS);
    timer.unref?.();
    this.waits.set(itemId, { wait, since: this.now(), timer });
  }

  end(itemId: string, phase?: StatusWait["phase"]): void {
    const current = this.waits.get(itemId);
    if (!current || (phase && current.wait.phase !== phase)) return;
    clearInterval(current.timer);
    this.waits.delete(itemId);
  }

  close(): void {
    for (const itemId of [...this.waits.keys()]) this.end(itemId);
  }
}
