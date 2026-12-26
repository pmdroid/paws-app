import { boundGitHubHost } from "../packages/plugin-github/src/host";
import type { GitHubBinding } from "../packages/plugin-github/src/github";
import { createFakeCodeHost, type CodeHost, type HostCheck, type HostRun } from "../src/plugins";

const STARTED = Date.UTC(2026, 11, 4, 0, 17);

type FakeJob = {
  id?: string;
  name: string;
  state: HostCheck["state"];
  cancelled?: true;
  log?: string;
};
export type FakeRun = Partial<Omit<HostRun, "run" | "commit">> & {
  id: number;
  commit: string;
  jobs?: FakeJob[];
};

export const hostRun = ({ id, jobs: _, ...run }: FakeRun): HostRun => ({
  run: { runId: String(id) },
  attempt: 1,
  workflow: ".github/workflows/ci.yml",
  event: "push",
  branch: "paws-ci/eng-1",
  state: "running",
  startedAt: STARTED,
  completedAt: null,
  url: `https://ci.example/runs/${id}/attempts/${run.attempt ?? 1}`,
  ...run,
});

export const hostCheck = (
  name: string,
  state: HostCheck["state"],
  more: Partial<HostCheck> = {},
): HostCheck => ({
  name,
  state,
  app: "ci",
  thirdParty: false,
  url: `https://ci.example/checks/${encodeURIComponent(name)}`,
  run: null,
  startedAt: STARTED,
  completedAt: null,
  ...more,
});

/* Why: The fake code host has no runs of its own, and Paws' CI history and candidate test need them. */
export function createCiHost(runs: FakeRun[] = []) {
  const { plugin, context, connection, remote, repository } = createFakeCodeHost();
  const jobsOf = ({ id, jobs = [] }: FakeRun) =>
    jobs.map((job, i) => ({ id: String(id * 100 + i), ...job }));
  const host: CodeHost & Required<Pick<CodeHost, "checkRuns" | "checkLogs">> = {
    ...plugin.host(context, connection),
    async checks(_repository, commit) {
      const value = runs
        .filter((run) => run.commit === commit)
        .flatMap((run) =>
          jobsOf(run).map(({ id: jobId, name, state, cancelled }) =>
            hostCheck(name, state, {
              ...(cancelled ? { cancelled } : {}),
              run: { runId: String(run.id), jobId },
            }),
          ),
        );
      return { known: true, value };
    },
    async checkLogs(_repository, { jobId }) {
      const job = runs.flatMap(jobsOf).find(({ id }) => id === jobId);
      return job?.log === undefined
        ? { state: "refused", message: "This job has no log." }
        : { state: "ready", value: job.log };
    },
    checkRuns: {
      async runs(_repository, commit) {
        return { known: true, value: runs.filter((run) => run.commit === commit).map(hostRun) };
      },
      async jobs(_repository, { runId }) {
        const run = runs.find(({ id }) => String(id) === runId);
        const jobs = run ? jobsOf(run) : [];
        return {
          known: true,
          value: jobs.map(({ id, name, state }) => ({ id, name, state, steps: null })),
        };
      },
      rerunFailed: async () => ({ state: "ready", value: [] }),
      cancel: async () => ({ state: "ready", value: null }),
    },
  };
  return { host, remote, repository, runs };
}

const unused = async () => {
  throw new Error("This test reads no repository.");
};
export const gitHubHost = (binding: GitHubBinding): CodeHost =>
  boundGitHubHost(binding, { gitAccess: unused, bot: unused });
