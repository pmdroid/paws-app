import type { CodeHostGuide } from "../../../plugins";
import { esc } from "./format";

type RunningCodeHost = { guide: CodeHostGuide; localOwner: boolean };

let running: RunningCodeHost | null = null;

export function setRunningCodeHost(guide: CodeHostGuide | undefined, localOwner: boolean): void {
  running = guide ? { guide, localOwner } : null;
}

export const runningCodeHost = (): RunningCodeHost | null => running;

/* Invariant: Null without a running code host. The text then says so, and names none. */
export const codeHostLabel = (): string | null => running?.guide.label ?? null;

export const viewOnCodeHost = (): string => `View on ${esc(codeHostLabel() ?? "the code host")}`;
