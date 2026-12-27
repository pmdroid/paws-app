import { journal, journalCaught } from "../journal";

const RESTART_LIMIT_MS = 45_000;

export function createShutdown(options: {
  stop: (exitCode: number, done: (code: number) => void) => Promise<void>;
  exit: (code: number) => void;
  startAgain: () => void;
  limitMs?: number;
}) {
  let stopping = false;
  let startsAgain = false;
  return {
    stopping: () => stopping,
    shutdown(exitCode = 0, restart = false) {
      // Invariant: Ctrl+C and SIGTERM stop Paws for good, also while it stops for a restart.
      startsAgain = restart && (startsAgain || !stopping);
      if (stopping) return;
      stopping = true;
      let ended = false;
      const end = (code: number) => {
        if (ended) return;
        ended = true;
        clearTimeout(limit);
        // Why: A signal that came while the database closed is still waiting to be handled.
        setTimeout(() => (startsAgain ? options.startAgain() : options.exit(code)), 0);
      };
      // Why: Nobody watches a restart from the dashboard, so a stop that hangs must not leave Paws dead.
      const limit = restart
        ? setTimeout(() => {
            journal("Paws did not stop in time for the restart, so it ends now.");
            end(1);
          }, options.limitMs ?? RESTART_LIMIT_MS)
        : undefined;
      options.stop(exitCode, end).catch((error) => {
        journalCaught(error, "Paws did not stop cleanly.", null);
        end(1);
      });
    },
  };
}
