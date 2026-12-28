import { journalCaught } from "../journal";

const LATEST_RELEASE_MS = 15 * 60_000;

export type NewVmRunner = { version: string; since: number };

export type NewVmRunnerRelease = Readonly<{
  // Why: Read inside transactions, so it never waits; null until the release is known.
  current(): NewVmRunner | null;
  resolve(): Promise<string | null>;
}>;

/* Invariant: Boat snapshots, the exe.dev image and Hetzner's first boot take the runner release of
 * a new issue VM from here, and older VMs are recycled against it. With a second source a new VM
 * could get a runner that Paws replaces at its next turn. A Paws installed from a release puts its
 * own runner on new VMs; one that runs from a source checkout puts the latest published one. */
export function createNewVmRunnerRelease(options: {
  installed: string | null;
  latest: () => Promise<string | null>;
  now?: () => number;
}): NewVmRunnerRelease {
  const now = options.now ?? Date.now;
  const { installed } = options;
  let known: NewVmRunner | null = installed === null ? null : { version: installed, since: now() };
  let asked: { at: number; release: Promise<string | null> } | null = null;
  return {
    current: () => known,
    resolve() {
      if (installed !== null) return Promise.resolve(installed);
      if (asked && now() - asked.at < LATEST_RELEASE_MS) return asked.release;
      const lookup = options.latest().catch((error: unknown) => {
        journalCaught(error, "issueVm.runnerRelease.latest", null);
        return null;
      });
      const release = lookup.then((version) => {
        // Why: A failed lookup is asked again at the next VM instead of in 15 minutes.
        if (version === null) asked = null;
        else if (version !== known?.version) known = { version, since: now() };
        return version ?? known?.version ?? null;
      });
      asked = { at: now(), release };
      return release;
    },
  };
}
