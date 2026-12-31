import { CARRIED_PREFIX } from "../closeout-spec";
import { BUILT_IN_HIGH_RISK_GLOBS, classifyRisk, VERIFY_STAGE_PREFIX } from "../core";
import {
  getCloseoutProgressSteps,
  getCandidatePathsSteps,
  type CandidateRisk,
  type CloseoutStepRecord,
  type Q,
  type Steps,
} from "../db";

const NO_MATCH = "no changed path matches";
const STANDARD_REVIEWS = new Map([
  ["security-review", "security review"],
  ["independent-review", "independent review"],
]);
const skippedByPaths = (step: CloseoutStepRecord) =>
  step.state === "skipped" && step.detail === NO_MATCH;

/* Security: A review without a list never counts as one that found nothing. A plugin's check has no evidence file, only its list. */
function reviewProblem(review: CloseoutStepRecord): string | null {
  const severity = review.findingSeverities?.find((level) => level !== "P3");
  if (severity) return `has a ${severity} finding`;
  const evidence = review.command.startsWith(VERIFY_STAGE_PREFIX) || review.evidencePath;
  return review.state === "passed" &&
    review.attempt >= 1 &&
    evidence &&
    Array.isArray(review.findingSeverities)
    ? null
    : "has no clean evidence for this head";
}

export function* automaticRiskApprovalSteps(
  q: Q,
  risk: CandidateRisk,
  input: {
    autoApproveHighRisk?: boolean;
    policyDigest?: string | null;
    policyPaths?: readonly string[] | null;
  },
): Steps<{ eligible: boolean; detail: string }> {
  const manual = (reason: string) => ({
    eligible: false,
    detail: `Manual approval required: ${reason}`,
  });
  if (!input.autoApproveHighRisk) return manual("automatic approval is off");
  if (risk.tier !== "high") return manual("risk is not high");
  const { policyDigest, policyPaths } = input;
  if (policyDigest == null || policyPaths == null) return manual("policy evidence is unavailable");
  const run = yield* getCloseoutProgressSteps(q, risk.itemId, risk.head);
  if (
    run?.decision !== "accepted" ||
    run.finishedAt === null ||
    run.base !== risk.base ||
    run.policyDigest !== policyDigest
  )
    return manual("Closeout has not accepted this head and policy");
  const paths = yield* getCandidatePathsSteps(q, risk.itemId, risk.head);
  if (
    paths === null ||
    classifyRisk(paths, BUILT_IN_HIGH_RISK_GLOBS).tier === "high" ||
    paths.some(
      (path) =>
        policyPaths.includes(path) ||
        path
          .toLowerCase()
          .split("/")
          .some((part) =>
            [
              ".claude",
              ".codex",
              ".cursor",
              "agents.md",
              "claude.md",
              "claude.local.md",
              "gemini.md",
              "copilot-instructions.md",
            ].includes(part),
          ),
    )
  )
    return manual(paths === null ? "changed paths are unavailable" : "changes the risk rules");
  const reviews = run.steps.filter((step) => step.kind === "review");
  for (const [id, name] of STANDARD_REVIEWS)
    if (!reviews.some((step) => step.id === id)) return manual(`${name} is missing`);
  for (const review of reviews) {
    const standard = STANDARD_REVIEWS.get(review.id);
    if (!standard && skippedByPaths(review)) continue;
    const problem = reviewProblem(review);
    if (problem) return manual(`${standard ?? review.id} ${problem}`);
  }
  if (run.steps.some((step) => step.detail?.startsWith(CARRIED_PREFIX)))
    return manual("a Closeout check was carried from an earlier commit");
  if (run.steps.some((step) => step.state !== "passed" && !skippedByPaths(step)))
    return manual("a Closeout check has not passed");
  return { eligible: true, detail: "Passes automatically: both reviews clean" };
}
