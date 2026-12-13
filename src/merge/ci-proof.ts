import { posix } from "node:path";
import { ciPattern, type PolicyDigests } from "../closeout-spec";
import {
  carriedAcceptForSteps,
  getCloseoutProgressSteps,
  getWorkItemSteps,
  listItemCiRunsSteps,
  type CloseoutStepRecord,
  type Db,
} from "../db";
import type { PullFacts } from "../github";

export async function proveFailedCi(
  store: Db,
  itemId: string,
  { head, readiness, containsMain }: PullFacts,
  repository: { owner: string; repo: string },
  policy: PolicyDigests | null,
) {
  if (!policy?.ci?.length || readiness.waitingChecks?.length) return null;
  const failures = readiness.checks?.filter((check) => check.state === "failed");
  if (!failures?.length || readiness.checks?.some((check) => check.state === "running"))
    return null;

  const { accepted, ciRun } = await store.run(function* (q) {
    const acceptedHead = (yield* getWorkItemSteps(q, itemId))?.acceptedHead;
    if (
      !acceptedHead ||
      (acceptedHead !== head && (yield* carriedAcceptForSteps(q, itemId, head)) !== acceptedHead)
    )
      return {};
    return {
      accepted: yield* getCloseoutProgressSteps(q, itemId, acceptedHead),
      ciRun: (yield* listItemCiRunsSteps(q, [itemId])).find(
        (run) => run.head === head && run.kind === "pull_request" && run.completedAt !== null,
      ),
    };
  });
  if (
    accepted?.decision !== "accepted" ||
    accepted.finishedAt === null ||
    accepted.policyDigest !== policy.digest
  )
    return null;

  const runIds = new Set<number>();
  const checkIds = new Set<string>();
  const seenJobs = new Set<number>();
  let unreached = false;
  const steps = new Map(accepted.steps.map((step) => [step.id, step]));
  const mappings = policy.ci.map((mapping) => ({ ...mapping, pattern: ciPattern(mapping.ci) }));
  const urlPrefix = `https://github.com/${repository.owner}/${repository.repo}/actions/runs/`;
  const runOf = (url: string | null) => /\/actions\/runs\/(\d+)(?:\/|$)/.exec(url ?? "")?.[1];
  const dependent = (check: (typeof failures)[number]) =>
    failures.some(
      (cause) =>
        cause !== check &&
        runOf(cause.url) !== undefined &&
        runOf(cause.url) === runOf(check.url) &&
        Date.parse(check.startedAt ?? "") >= Date.parse(cause.completedAt ?? ""),
    );
  let causes = 0;
  for (const failure of failures) {
    if (!readiness.failedActions?.includes(failure.name)) return null;
    const action = failure.url?.toLowerCase().startsWith(urlPrefix.toLowerCase())
      ? /^(\d+)(?:\/job\/(\d+))?\/?$/.exec(failure.url.slice(urlPrefix.length))
      : null;
    if (!action) return null;
    const runId = Number(action[1]);
    if (!Number.isSafeInteger(runId) || runId <= 0) return null;
    const jobs = ciRun?.runId === runId ? (ciRun.failedJobs ?? []) : [];
    for (const job of jobs)
      if (job.name === failure.name && (action[2] === undefined || job.id === Number(action[2])))
        seenJobs.add(job.id);
    runIds.add(runId);
    if (dependent(failure)) continue;
    causes += 1;
    const matched = mappings.filter(({ pattern }) => pattern.test(failure.name));
    if (!matched.length) return null;
    for (const { id, selectsTests } of matched) {
      const step = steps.get(id);
      if (
        step?.kind !== "command" ||
        step.state !== "passed" ||
        step.exitCode !== 0 ||
        step.detail?.split("\n", 1)[0] !== "exited 0"
      )
        return null;
      if (id === "test" || selectsTests) {
        const job = jobs.find(
          (entry) => entry.id === Number(action[2]) && entry.name === failure.name,
        );
        const proven =
          step.testSelection?.head === accepted.head
            ? testFilesProven(
                step,
                job?.tests,
                repository.repo,
                head === accepted.head && containsMain,
              )
            : null;
        if (!proven) return null;
        unreached ||= proven === "unreached";
      }
      checkIds.add(id);
    }
  }
  if (!causes) return null;
  if (ciRun && runIds.has(ciRun.runId) && ciRun.failedJobs?.some((job) => !seenJobs.has(job.id)))
    return null;
  return { runIds: [...runIds], checks: [...checkIds].sort(), unreached };
}

const RECORDED_TEST_LIMIT = 5;

function testFilesProven(
  step: CloseoutStepRecord,
  tests: { location: string | null }[] | null | undefined,
  repository: string,
  sameHead: boolean,
) {
  const selection = step.testSelection;
  if (!selection || !tests?.length || tests.length >= RECORDED_TEST_LIMIT) return null;
  const exact =
    sameHead &&
    selection.mode === "selected" &&
    selection.selectedBy === "graph" &&
    selection.exact === true &&
    selection.targets !== undefined;
  let unreached = false;
  const proven = tests.every(({ location }) => {
    if (!location) return false;
    const file = location.replace(/:\d+$/, "");
    const checkout = `/home/runner/work/${repository}/${repository}/`;
    const relative = posix.normalize(
      file.startsWith(checkout) ? file.slice(checkout.length) : file,
    );
    if (
      relative === "." ||
      relative === ".." ||
      relative.startsWith("../") ||
      posix.isAbsolute(relative)
    )
      return false;
    if (selection.mode === "full" || selection.targets?.includes(relative) === true) return true;
    const testFile = exact && /\.(test|spec)\.[cm]?[jt]sx?$/.test(relative);
    unreached ||= testFile;
    return testFile;
  });
  return proven ? (unreached ? ("unreached" as const) : ("selected" as const)) : null;
}
