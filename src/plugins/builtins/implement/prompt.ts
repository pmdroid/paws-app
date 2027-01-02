import type { ImplementTask } from "../../api";

export function closeoutPrompt(): string {
  return [
    "After changes and before finishing, call list_checks.",
    "It returns the required checks, matched paths, statuses, and the pending ids to run with run_check.",
    "It does not run checks.",
    "Run only the pending ids listed, in order, with run_check, then call list_checks again. Closeout reruns every check after the turn.",
    "run_check runs matching setup steps first.",
    "Further edits can make passed checks stale.",
    "If blocked is non-null, stop retrying. When the blocker is an exhausted check, finish with a short note on why, and Paws asks the team how to continue. Otherwise report the blocker.",
    "When list_checks shows a broken rule, fix it unless the break is intended. If it is intended, say so and why in the final response.",
    "If a required check fails, fix it and call run_check again.",
    "If you cannot fix it, call ask_team with the error and what you tried.",
    "To have a failed check pass anyway, call request_bypass, when you have it, with the id and your reason. Only a person can approve that, and an ask_team answer never bypasses a check.",
    "Reviews stay in required and are not pending. An independent reviewer runs those.",
    "When CI failed and `gh` is signed in, read the failed jobs' logs with `gh run view <run-id> --log-failed` before changing code.",
    "Decide per failed job: if it is unrelated to your change, call rerun_ci once with your evidence; otherwise fix it. If you only re-run CI, don't change any file; Paws waits for CI without another Closeout.",
  ].join(" ");
}

export function closeoutFocusPrompt(
  focus: NonNullable<ImplementTask["closeoutFocus"]>,
  conflictRun?: readonly string[],
  ciFailed?: readonly string[],
): string {
  const head = focus.head.slice(0, 12);
  if (conflictRun?.length)
    return `This restart only resolves a merge conflict with main. list_checks lists only ${conflictRun.join(", ")} as pending. The other checks passed on ${head} and Paws does not run them again for this fix. Resolve the conflict and change nothing else.`;
  if (ciFailed?.length)
    return [
      `CI failed on ${head} in ${ciFailed.join(", ")}. Run the failing tests related to your change before you end your turn.`,
      ...(focus.since?.length
        ? [
            `Closeout runs ${focus.since.join(", ")} only for what changed after ${head}; GitHub CI runs the full suite before the merge.`,
          ]
        : []),
      `If you change files, list_checks lists as pending the checks CI failed and those whose paths include files you change after ${head}. The others passed on ${head}, and Paws keeps them.`,
    ].join("\n");
  return focus.scope === "failed"
    ? `Closeout failed on ${head}. list_checks lists only the checks that did not pass there as pending; fix them and rerun only those. The others passed on ${head}, and Closeout reruns them at the end.`
    : `list_checks lists as pending only the checks whose paths include files you change after ${head}. The others passed on ${head}, and Closeout reruns them at the end.`;
}

export function repeatedFindingsPrompt(
  files: NonNullable<ImplementTask["repeatedFindings"]>,
): string {
  return [
    "## Files that failed review more than once",
    ...files.flatMap(({ path, findings }) => [
      `${path}:`,
      ...findings.map((entry) => `- ${entry.severity} at ${entry.location}: ${entry.explanation}`),
    ]),
    "Patching the reported line has not worked for these files. Find the design flaw they share and change that mechanism, or call propose_split if the fix doesn't fit this pull request.",
  ].join("\n");
}

const POST_UPDATE_PROMPT =
  "Call post_update when a step of your plan completes or changes, when you find something that matters (a cause, a constraint, a failing or passing check), and when you are blocked. Say what you found and what you do next. Combine changes that happen close together.";

const REPLY_PROMPT =
  "When a person asks you something or sends a follow-up, answer them with reply; it posts in the conversation where they wrote. Use post_update only for progress.";

function hiddenPathsPrompt(paths: readonly string[]): string {
  return `Not checked out in this run: ${paths.join(", ")}.\nAsk in the session if the task needs one of them.`;
}

export function implementPrompt(input: ImplementTask): string {
  const brief = [
    `Implement ${input.identifier}: ${input.title}.`,
    ...(input.continuesBranch ? [continuationPrompt(input.continuesBranch)] : []),
    ...(input.brief ? [input.brief] : []),
    "Work only in this repository.",
    "History older than the last 200 commits has no file contents in this checkout, so git show or git blame on old versions can fail. Read the current files instead.",
    ...(input.hiddenPaths?.length ? [hiddenPathsPrompt(input.hiddenPaths)] : []),
    "When this repository has `test/proofs/` and you change how an item moves through Paws (issue sources, GitHub, merge, questions), add or update a proof scenario in `test/proofs/` that shows the new behaviour, and run `bun run verify:proof <name>`.",
    "For a command expected to take more than a few minutes, start it once and wait on it with your own tools, for example run it in the background and wait for it to finish, rather than polling it in a loop.",
    "When you need a product decision, call ask_team with select options when there is a closed set of choices. ask_team ends your turn, and the answer arrives as your next message, so state the question completely and stop working on that path.",
    "Call update_plan with the full working checklist whenever the steps or their statuses change. Statuses are pending, inProgress, completed, and canceled. Leave verification and publication out of that list.",
    POST_UPDATE_PROMPT,
    "People and other agents may push to this branch. Keep their commits; never force-push or reset the branch to drop them.",
    REPLY_PROMPT,
    closeoutPrompt(),
    ...(input.closeoutFocus
      ? [closeoutFocusPrompt(input.closeoutFocus, input.conflictRun, input.ciFailed)]
      : []),
    ...(input.repeatedFindings?.length ? [repeatedFindingsPrompt(input.repeatedFindings)] : []),
    "When the code change is ready, call open_pull_request with a title and a description of what changed, why, and how you verified it.",
    "This item ends when its pull request merges. When you split the work into several pull requests, ship one and list up to 3 parts in open_pull_request's `remaining`. Paws lists each part under Left for later and saves it as a proposed follow-up in Paws after the merge. For more than 3 parts, call ask_team.",
    "Commit your work yourself in reviewable steps, each with a message that says what changed and why. Paws commits anything you leave uncommitted when you finish.",
  ].join("\n");
  const prompt = input.handoff?.trim() ? `${input.handoff.trim()}\n\n${brief}` : brief;
  return `${input.arrived ? `${input.arrived}\n\n` : ""}${prompt}${input.pullRequestTemplate ?? ""}`;
}

function continuationPrompt(branch: string): string {
  return `This continues earlier work on this issue. The checkout starts at the tip of \`${branch}\`, which holds the earlier attempt's commits, and its pull request stays the same. Review what is already there with git log and git diff origin/main before changing anything, and build on it rather than starting over.`;
}
