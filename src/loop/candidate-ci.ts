import { readyValue, RepositoryUnavailableError } from "../git";
import type { CodeHost, HostCall, HostRun, Known } from "../plugins";

export const CI_WORKFLOW = ".github/workflows/ci.yml";
export const CI_TEST_SHARDS: readonly string[] = [
  ...Array.from({ length: 10 }, (_, i) => `test (${i + 1}/10)`),
  ...Array.from({ length: 4 }, (_, i) => `test (postgres ${i + 1}/4)`),
];

export type CandidateCiResult =
  | { state: "pending" }
  | { state: "passed"; run: HostRun }
  | { state: "failed"; run: HostRun; jobs: string[] }
  | { state: "interrupted"; run: HostRun; reason: string }
  | { state: "unusable"; reason: string };

export type CandidateCiInput = {
  host: CodeHost;
  repository: string;
  head: string;
  after?: HostRun | undefined;
};

export const newestRun = (runs: readonly HostRun[]): HostRun | undefined =>
  runs.toSorted((a, b) => Number(b.run.runId) - Number(a.run.runId))[0];

const live = ({ state }: HostRun) => state === "queued" || state === "running";

export async function candidateCiResult(
  input: CandidateCiInput,
  call?: HostCall,
): Promise<CandidateCiResult> {
  const { host, repository, head, after } = input;
  const unusable = (reason: string): CandidateCiResult => ({ state: "unusable", reason });
  if (!host.checkRuns) return unusable("the code host doesn't show CI runs");
  const known = async <T>(read: () => Promise<Known<T>>): Promise<T> => {
    let answer = await read();
    if (!answer.known && answer.retryAt === undefined) {
      // Why: An unknown answer doesn't say whether the host is down, and a job waits out an outage.
      readyValue(await host.files.resolve(repository, null, call));
      answer = await read();
    }
    if (answer.known) return answer.value;
    if (answer.retryAt === undefined) throw new Error(answer.reason);
    throw new RepositoryUnavailableError(answer.reason, answer.retryAt);
  };
  const { checkRuns } = host;
  const run = newestRun(
    (await known(() => checkRuns.runs(repository, head, call))).filter(
      ({ workflow, event, branch }) =>
        workflow.split("@")[0] === CI_WORKFLOW &&
        event === "push" &&
        branch?.startsWith("paws-ci/"),
    ),
  );
  const seen = after && run?.run.runId === after.run.runId && run.attempt <= after.attempt;
  if (!run || seen || run.state === "queued") return { state: "pending" };
  const jobs = await known(() => checkRuns.jobs(repository, run.run, run.attempt, call));
  const shards = CI_TEST_SHARDS.map((name) => jobs.filter((job) => job.name === name));
  const missing = CI_TEST_SHARDS.filter(
    (_, i) => shards[i]!.length !== 1 || shards[i]![0]!.state !== "passed",
  );
  if (missing.length === 0) return { state: "passed", run };
  if (live(run)) return { state: "pending" };
  const failed = jobs.filter(({ state }) => state === "failed");
  if (failed.length > 0) {
    const checks = await known(() => host.checks(repository, head, call));
    // Why: A job says only that it failed, and its check says whether someone cancelled it.
    const stopped = new Set(checks.filter((check) => check.cancelled).map((c) => c.run?.jobId));
    const broken = failed.filter(({ id }) => !stopped.has(id));
    const tests = broken.filter(({ name }) => CI_TEST_SHARDS.includes(name));
    if (tests.length > 0) return { state: "failed", run, jobs: tests.map(({ name }) => name) };
    if (broken.length < failed.length)
      return { state: "interrupted", run, reason: `CI run ${run.run.runId} was cancelled` };
  }
  return unusable(`CI did not pass ${missing.join(", ")}`);
}
