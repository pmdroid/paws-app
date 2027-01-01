import { setTimeout as delay } from "node:timers/promises";

export type Wait = (ms: number) => Promise<unknown>;
export type Step = { name: string; ok: boolean; seconds: number; problem?: string };

/* Why: One line per step while the run goes, and the same steps as JSON at the end. A problem's text
 * can come from a service, so known keys are cut out of it.
 */
export function runSteps(say: (line: string) => void, secrets: readonly string[] = []) {
  const steps: Step[] = [];
  const clean = (error: unknown) =>
    secrets.reduce(
      (text, secret) => text.replaceAll(secret, "[key]"),
      error instanceof Error ? error.message : String(error),
    );
  return {
    steps,
    clean,
    async step<T>(name: string, work: () => Promise<T>): Promise<T> {
      const from = performance.now();
      const seconds = () => Math.round((performance.now() - from) / 1_000);
      try {
        const result = await work();
        steps.push({ name, ok: true, seconds: seconds() });
        say(`ok      ${name} (${seconds()} s)`);
        return result;
      } catch (error) {
        const problem = clean(error);
        steps.push({ name, ok: false, seconds: seconds(), problem });
        say(`failed  ${name}: ${problem}`);
        throw error;
      }
    },
  };
}

export type Steps = ReturnType<typeof runSteps>;

/* Why: Ends with what it waited for, so that a run that stops says which answer never came. */
export async function until<T>(
  what: string,
  read: () => Promise<T | null | undefined | false>,
  options: { withinMs: number; everyMs?: number; wait?: Wait; now?: () => number },
): Promise<T> {
  const { withinMs, everyMs = 2_000, wait = delay, now = Date.now } = options;
  const deadline = now() + withinMs;
  for (;;) {
    const found = await read();
    if (found) return found;
    if (now() >= deadline)
      throw new Error(`${what} did not happen within ${Math.round(withinMs / 60_000)} minutes.`);
    await wait(everyMs);
  }
}

export function check(holds: boolean, otherwise: string): asserts holds {
  if (!holds) throw new Error(otherwise);
}
