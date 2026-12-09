import { journal } from "./db";

/** Cleanup groups keep the total async wait below systemd's stop deadline. */
const STOP_WAIT_MS = 5_000;

type StopStage = { name: string; stop: () => unknown; waitMs?: number };
type StopFailure = { stage: string; error: unknown };

export class PawsStopError extends Error {
  constructor(
    readonly failures: readonly StopFailure[],
    readonly stateFlushed: boolean,
  ) {
    super("Paws shutdown encountered cleanup failures", { cause: failures[0]?.error });
    this.name = "PawsStopError";
  }
}

/** Attempt every cleanup, including the durable state flush, even after a failure. */
export async function stopPawsComponents(input: {
  groups: readonly (readonly StopStage[])[];
  flush: () => unknown;
  close: () => unknown;
  waitMs?: number;
}): Promise<void> {
  const failures: StopFailure[] = [];
  const stop = async (stage: StopStage) => {
    const waitMs = stage.waitMs ?? input.waitMs ?? STOP_WAIT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(stage.stop),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`did not stop within ${waitMs}ms`)), waitMs);
        }),
      ]);
    } catch (error) {
      failures.push({ stage: stage.name, error });
    } finally {
      clearTimeout(timer);
    }
  };
  for (const group of input.groups) await Promise.all(group.map(stop));
  let stateFlushed = false;
  try {
    await input.flush();
    stateFlushed = true;
  } catch (error) {
    failures.push({ stage: "state flush", error });
  }
  try {
    await input.close();
  } catch (error) {
    stateFlushed = false;
    failures.push({ stage: "database close", error });
  }
  if (failures.length > 0) throw new PawsStopError(failures, stateFlushed);
}

/** Shared by signal shutdown and startup failure so stop rejections reach the journal. */
export async function shutdownPaws(
  paws: { stop: () => Promise<void> },
  requestedCode = 0,
  exit: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  let code = requestedCode;
  try {
    await paws.stop();
  } catch (error) {
    const failures = error instanceof PawsStopError ? error.failures : [{ stage: "stop", error }];
    for (const failure of failures) {
      journal(`Paws shutdown failed at ${failure.stage}: ${errorDetail(failure.error)}`);
    }
    if (!(error instanceof PawsStopError && error.stateFlushed)) code = 1;
  }
  exit(code);
}

/**
 * The error with its stack frames. Bun does not always put `Name: message` at the top of
 * `stack`, so the cause leads the line whatever the stack holds.
 */
function errorDetail(error: unknown): string {
  const head = String(error);
  if (!(error instanceof Error) || !error.stack) return head;
  if (error.stack.startsWith(head)) return error.stack;
  const frames = error.stack.split("\n").filter((line) => line.trimStart().startsWith("at "));
  return [head, ...frames].join("\n");
}
