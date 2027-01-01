import { setTimeout as delay } from "node:timers/promises";
import type { ProviderSettings } from "./settings";
import { runSteps, type Step, type Steps, type Wait } from "./steps";
import { vmAccount } from "./vm-account";

const RUN_WITHIN_MS = 30 * 60_000;

type Say = (line: string) => void;
type Result = { provider: string; ok: boolean; steps: Step[]; problem?: string };

/* Why: The same run at each VM provider, one after the other, because every run needs the same port.
 * A failure at one says nothing about the next, so only a person ends them all.
 *
 * Invariant: A run ends after 30 minutes or at the signal by throwing at its next wait, so its own
 * cleaning up still happens.
 */
export async function realRuns<Settings extends ProviderSettings>(
  all: readonly Settings[],
  work: (run: { settings: Settings; steps: Steps; say: Say; wait: Wait }) => Promise<void>,
  { say, signal, withinMs = RUN_WITHIN_MS }: { say: Say; signal: AbortSignal; withinMs?: number },
): Promise<boolean> {
  const secrets = all
    .flatMap((settings) => Object.entries(settings))
    .filter(([name]) => /_(KEY|SECRET)$/.test(name))
    .map(([, value]) => value);
  const runs: Result[] = [];
  for (const settings of all) {
    const provider = vmAccount(settings).title;
    say(`\n${provider}`);
    runs.push({ provider, ...(await oneRun(settings)) });
  }
  say("");
  for (const { provider, ok, problem } of runs)
    say(ok ? `ok      ${provider}` : `failed  ${provider}: ${problem}`);
  const ok = runs.every((run) => run.ok);
  say(JSON.stringify({ ok, runs }));
  return ok;

  async function oneRun(settings: Settings): Promise<Omit<Result, "provider">> {
    const steps = runSteps(say, secrets);
    const late = new AbortController();
    const deadline = setTimeout(
      () => late.abort(new Error(`The run took longer than ${withinMs / 60_000} minutes.`)),
      withinMs,
    );
    const stopped = AbortSignal.any([signal, late.signal]);
    const wait: Wait = async (ms) => {
      await delay(ms, undefined, { signal: stopped }).catch(() => {
        throw stopped.reason;
      });
    };
    try {
      signal.throwIfAborted();
      await work({ settings, steps, say, wait });
      return { ok: true, steps: steps.steps };
    } catch (error) {
      return { ok: false, steps: steps.steps, problem: steps.clean(error) };
    } finally {
      clearTimeout(deadline);
    }
  }
}
