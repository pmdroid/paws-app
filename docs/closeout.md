# Review checks and evidence

Closeout checks an agent's work before Paws merges its pull request. Each repository chooses its checks in its [Closeout policy](closeout-policy.md), `.agents/closeout.yaml` on `origin/main`. CI, reviews and GitHub branch protection also determine when a pull request can merge.

When a command uses `run_in: ci`, Paws opens a draft so the repository's pull request workflow can run alongside the agent reviews. Closeout reads the jobs for that commit. A fix updates the same draft. With only VM commands, Paws waits for Closeout to accept the work before opening the draft.

## Follow verification

Open the issue in the dashboard to see the current run, check results, review findings and evidence. Command checks run the repository's configured commands. Independent reviews inspect the proposed change. Evidence checks require the files requested by the policy.

When a check fails, Paws can send the findings back to the agent for another attempt. A candidate that grew past the policy's line limit, or doubled since the previous round, is first sent back to narrow the change to the issue. Retry budgets come from the [configuration](configuration.md#closeout-retry) and the repository policy. If Paws needs a decision, it asks in Linear and on the question page.

## Review evidence

Open each evidence file and compare it with the requested change. A visual review may ask you to accept the result or request changes. Explain what needs to change when rejecting it. Review the latest files: replacements need a fresh review.

The Approvals page lists every open request of a check that you can see, oldest first, and its menu entry counts the ones you may answer. You can answer there or on the page of the work.

An approval applies to the evidence and candidate you reviewed. Changed evidence may require another approval.

## Resolve a verification question

Read the failed check and its output before choosing an action. When review rounds run out, the question lists the diff size of each round, so a change that kept growing shows at a glance. You can give the agent guidance, retry verification when the problem is resolved, or use the dashboard's available controls. If you bypass a check, supply the reason requested by Paws.

## Follow merging

Only accepted work on a pull request that is ready for review can enter the merge queue. Drafts wait outside it until the [ready setting](configuration.md#pull-requests) takes effect or someone marks them ready. Paws waits for required CI and reviews. If the target branch moves or a reviewer requests changes, Paws follows your [merge settings](configuration.md#merging) and may ask the agent to fix or recheck the work.

When the pull request merges, Paws saves the parts listed under **Left for later** as follow-ups linked to the merged work. You can start or dismiss each one in Paws. If the work came from a tracker, Paws replies in the original session with links to the follow-ups. If no workspace member can take the work, the reply lists the parts as text.
