import { git } from "../acp";
import {
  emitJobReady,
  getRunSteps,
  getWorkItemSteps,
  latestHumanTurnSteps,
  listRebaseReturnsSteps,
  markRunSteps,
  recordRebaseReturnSteps,
  saveCheckpointSteps,
  type Db,
  type Job,
  type Q,
  type Steps,
  type WorkItemRecord,
} from "../db";
import { UPSTREAM_MAIN_REF, type CandidateTopology } from "../github";
import { REBASE_CONFLICT_INSTRUCTION, rebaseBudgetForSteps } from "../merge";
import { fixRoundFinishedSteps } from "./fix-round-notice";
import { askSteps, restartSteps } from "./operations";

export type BranchTopology = CandidateTopology;

export type ConflictTopologyViolation =
  | { kind: "not_rebased"; targetMain: string; actualBase: string }
  | { kind: "merge_commits"; commits: readonly string[] }
  | { kind: "multiple_commits"; count: number };

const SHA = /^[a-f0-9]{40}$/;

/** Pure check of a conflict-fix turn's resulting branch topology against `targetMain`. */
export function conflictTopologyViolations(
  topology: BranchTopology,
  targetMain: string,
): ConflictTopologyViolation[] {
  const violations: ConflictTopologyViolation[] = [];
  if (!topology.rebasedOntoMain)
    violations.push({
      kind: "not_rebased",
      targetMain: targetMain.toLowerCase(),
      actualBase: topology.base.toLowerCase(),
    });
  if (topology.mergeCommits.length > 0)
    violations.push({
      kind: "merge_commits",
      commits: topology.mergeCommits.map((sha) => sha.toLowerCase()),
    });
  if (topology.commits > 1)
    violations.push({
      kind: "multiple_commits",
      count: topology.commits,
    });
  return violations;
}

function formatViolation(violation: ConflictTopologyViolation): string {
  switch (violation.kind) {
    case "not_rebased":
      return `The branch is still based on \`${violation.actualBase.slice(0, 7)}\` instead of \`origin/main\` (\`${violation.targetMain.slice(0, 7)}\`).`;
    case "merge_commits": {
      const shown = violation.commits.slice(0, 5).map((sha) => `\`${sha.slice(0, 7)}\``);
      const list = `${shown.join(", ")}${violation.commits.length > 5 ? ", ..." : ""}`;
      return `Found ${violation.commits.length === 1 ? "a merge commit" : `${violation.commits.length} merge commits`} on the branch (${list}). Do not run \`git merge\` to resolve conflicts with \`main\`.`;
    }
    case "multiple_commits":
      return `The branch has ${violation.count} commits above \`origin/main\` instead of 1 squashed commit.`;
  }
}

export function conflictTopologySummary(violations: readonly ConflictTopologyViolation[]): string {
  return violations
    .map((violation) => {
      switch (violation.kind) {
        case "not_rebased":
          return `not rebased onto main ${violation.targetMain.slice(0, 7)} (base ${violation.actualBase.slice(0, 7)})`;
        case "merge_commits":
          return `${violation.commits.length} merge commit${violation.commits.length === 1 ? "" : "s"} (${violation.commits
            .slice(0, 3)
            .map((sha) => sha.slice(0, 7))
            .join(", ")})`;
        case "multiple_commits":
          return `${violation.count} commits instead of 1`;
      }
    })
    .join("; ");
}

/** Crisp handoff stating the exact topology violation(s) and recovery steps. */
export function conflictTopologyHandoff(violations: readonly ConflictTopologyViolation[]): string {
  const bullets = violations.map((violation) => `- ${formatViolation(violation)}`).join("\n");
  const hasMerge = violations.some((violation) => violation.kind === "merge_commits");
  const hasNotRebased = violations.some((violation) => violation.kind === "not_rebased");
  const recovery = hasMerge
    ? "To recover without losing your resolved changes: if your working tree already contains the conflict resolution against `origin/main`, run `git reset --soft origin/main` and commit once so your branch has a single linear commit directly on top of `origin/main` (keeping the pull request title as the subject, original commit subjects in the body, and each distinct Co-authored-by trailer once). Otherwise, squash your branch commits to one commit with `git reset --soft $(git merge-base HEAD origin/main)` and `git commit`, then rebase onto `origin/main` without fetching again and without creating a merge commit."
    : hasNotRebased
      ? "To recover: squash your branch to one commit with `git reset --soft $(git merge-base HEAD origin/main)` and `git commit`, then run `git rebase origin/main` without fetching again and without a merge commit."
      : "To recover: squash your branch commits above `origin/main` into one commit with `git reset --soft $(git merge-base HEAD origin/main)` and commit once with the pull request title as the subject, the original subjects in the body, and each distinct Co-authored-by trailer kept once.";
  const verify =
    "Before ending your turn, verify `git merge-base --is-ancestor origin/main HEAD`, `git rev-list --merges origin/main..HEAD` is empty, and `git rev-list --count origin/main..HEAD` is 1, then run the checks again.";
  return [
    "Your conflict-fix turn ended with a branch topology Paws cannot accept:",
    bullets,
    "",
    `${recovery} ${verify}`,
    "",
    REBASE_CONFLICT_INSTRUCTION,
  ].join("\n");
}

/**
 * Inspect a local worktree or bare mirror for the branch's topology against `targetMain`.
 * Returns null if `targetMain` or `head` cannot be verified locally so callers fail safely.
 */
export async function readLocalBranchTopology(
  repo: string,
  head: string,
  targetMain: string,
  runGit: (args: string[]) => Promise<string> = git,
): Promise<BranchTopology | null> {
  const normalizedHead = head.toLowerCase();
  const normalizedMain = targetMain.toLowerCase();
  if (!SHA.test(normalizedHead) || !SHA.test(normalizedMain)) return null;
  const hasTarget = await runGit(["-C", repo, "cat-file", "-e", `${normalizedMain}^{commit}`]).then(
    () => true,
    () => false,
  );
  if (!hasTarget) return null;
  const hasHead = await runGit(["-C", repo, "cat-file", "-e", `${normalizedHead}^{commit}`]).then(
    () => true,
    () => false,
  );
  if (!hasHead) return null;
  const rebasedOntoMain = await runGit([
    "-C",
    repo,
    "merge-base",
    "--is-ancestor",
    normalizedMain,
    normalizedHead,
  ]).then(
    () => true,
    () => false,
  );
  // Use the newest local main ref that descends from targetMain so commits on main itself
  // (including merge commits on main) are never counted as branch commits.
  let mainRef = normalizedMain;
  for (const ref of [UPSTREAM_MAIN_REF, "origin/main"]) {
    const resolved = await runGit([
      "-C",
      repo,
      "rev-parse",
      "--verify",
      "--quiet",
      `${ref}^{commit}`,
    ])
      .then((output) => output.trim().toLowerCase())
      .catch(() => "");
    if (!SHA.test(resolved) || resolved === mainRef) continue;
    const descends = await runGit([
      "-C",
      repo,
      "merge-base",
      "--is-ancestor",
      mainRef,
      resolved,
    ]).then(
      () => true,
      () => false,
    );
    if (descends) mainRef = resolved;
  }
  const base = (await runGit(["-C", repo, "merge-base", normalizedHead, mainRef]))
    .trim()
    .toLowerCase();
  if (!SHA.test(base)) return null;
  const mergesOutput = (
    await runGit(["-C", repo, "rev-list", "--merges", `${base}..${normalizedHead}`])
  ).trim();
  const mergeCommits = mergesOutput
    ? mergesOutput
        .split("\n")
        .map((line) => line.trim().toLowerCase())
        .filter((line) => SHA.test(line))
    : [];
  const commits = Number(
    (await runGit(["-C", repo, "rev-list", "--count", `${base}..${normalizedHead}`])).trim(),
  );
  if (!Number.isSafeInteger(commits) || commits < 0) return null;
  return { rebasedOntoMain, mergeCommits, commits, base };
}

/**
 * Determine whether a conflict-fix turn targets `main` and which `main` commit it must rebase onto.
 * Push conflicts rebase onto the moved pull request branch (not `main`), so they are skipped.
 */
export async function conflictTargetMain(
  store: Db,
  itemId: string,
  fetchedMain: string | null,
): Promise<{ skip: boolean; targetMain: string | null }> {
  const latest = await store.run(function* (q) {
    const turn = yield* latestHumanTurnSteps(q, itemId);
    const returns = yield* listRebaseReturnsSteps(q, itemId, turn);
    return returns.at(-1) ?? null;
  });
  if (latest?.reason === "push") return { skip: true, targetMain: null };
  const candidate = latest?.base ?? fetchedMain;
  return {
    skip: false,
    targetMain: candidate && SHA.test(candidate.toLowerCase()) ? candidate.toLowerCase() : null,
  };
}

export type EnforceConflictTopologyResult = {
  outcome: "ok" | "restarted" | "asked" | "stale";
  violations: ConflictTopologyViolation[];
};

/**
 * Enforce clean rebased branch topology after a conflict-fix turn.
 * Clean topology returns `"ok"`. Violations restart the item via `restartSteps` (consuming the
 * shared rebase budget) or escalate to `rebase_budget_spent` via `askSteps` when the budget is spent.
 */
export async function enforceConflictTopology(
  store: Db,
  input: {
    item: WorkItemRecord;
    runId: string;
    sessionId: string | null;
    head: string;
    targetMain: string;
    topology: BranchTopology;
    activeJob?: Pick<Job, "id" | "activationId" | "jobKey" | "payload">;
    now: number;
  },
): Promise<EnforceConflictTopologyResult> {
  const violations = conflictTopologyViolations(input.topology, input.targetMain);
  if (violations.length === 0) return { outcome: "ok", violations: [] };
  const result = await store.transaction((q) => enforceConflictTopologySteps(q, input, violations));
  if (result.armed) emitJobReady(store);
  return { outcome: result.outcome, violations };
}

function* enforceConflictTopologySteps(
  q: Q,
  input: {
    item: WorkItemRecord;
    runId: string;
    sessionId: string | null;
    head: string;
    targetMain: string;
    topology: BranchTopology;
    activeJob?: Pick<Job, "id" | "activationId" | "jobKey" | "payload">;
    now: number;
  },
  violations: readonly ConflictTopologyViolation[],
): Steps<{ outcome: "restarted" | "asked" | "stale"; armed: boolean }> {
  const current = yield* getWorkItemSteps(q, input.item.id);
  if (
    !current ||
    current.version !== input.item.version ||
    current.state !== "running" ||
    current.cancelRequested
  )
    return { outcome: "stale", armed: false };
  yield* saveCheckpointSteps(q, current.id, {
    ...current.checkpoint,
    phase: "running",
    baseSha: input.topology.base,
    wipCommit: input.head,
  });
  const conflict = { base: input.targetMain, files: null, reason: "merge" as const };
  const budget = yield* rebaseBudgetForSteps(q, current.id, conflict, input.now);
  if (!budget.allowed) {
    if (input.sessionId === null) return { outcome: "stale", armed: false };
    const summary = conflictTopologySummary(violations);
    yield* askSteps(
      q,
      {
        itemId: current.id,
        runId: input.runId,
        sessionId: input.sessionId,
        version: current.version,
      },
      "ci-help",
      `${budget.message} The last conflict-fix turn did not leave a cleanly rebased branch (${summary}). Reply with guidance to continue, or stop the task.`,
      { now: input.now, reason: "rebase_budget_spent" },
    );
    if ((yield* getRunSteps(q, input.runId))?.status === "active")
      yield* markRunSteps(q, input.runId, "ended", input.now);
    return { outcome: "asked", armed: false };
  }
  if (input.activeJob) yield* fixRoundFinishedSteps(q, input.activeJob, input.now);
  const job = yield* restartSteps(q, current, {
    reason: "conflict",
    body: conflictTopologyHandoff(violations),
    jobKey: `conflict-topology:${current.id}:${current.version}`,
    now: input.now,
    fix: {
      triggers: { base: input.targetMain },
      headBefore: input.head,
    },
  });
  if (job === null) return { outcome: "stale", armed: false };
  yield* recordRebaseReturnSteps(q, {
    itemId: current.id,
    jobId: job.id,
    candidate: input.head,
    reason: "merge",
    base: input.targetMain,
    files: null,
    recordedAt: input.now,
  });
  return { outcome: "restarted", armed: job.armed };
}
