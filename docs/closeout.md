# Review checks and evidence

Closeout checks an agent's work before Paws merges its pull request. Each repository chooses its checks in its [Closeout policy](closeout-policy.md), `.agents/closeout.yaml` on `origin/main`. CI, reviews and GitHub branch protection also determine when a pull request can merge.

When a command uses `run_in: ci`, Paws opens a draft so the repository's pull request workflow can run alongside the agent reviews. Closeout reads the jobs for that commit. A fix updates the same draft. With only VM commands, Paws waits for Closeout to accept the work before opening the draft.

## Follow verification

Open the issue in the dashboard to see the current run, check results, review findings and evidence. Command checks run the repository's configured commands. Independent reviews inspect the proposed change. Evidence checks require the files requested by the policy.

When a check fails, Paws can send the findings back to the agent for another attempt. A candidate that grew past the policy's line limit, or doubled since the previous round, is first sent back to narrow the change to the issue. Retry budgets come from the [configuration](configuration.md#closeout-retry) and the repository policy. If Paws needs a decision, it asks in Linear and on the question page.

## Review evidence

Open each evidence file and compare it with the requested change. A visual review may ask you to accept the result or request changes. Explain what needs to change when rejecting it. Review the latest files: replacements need a fresh review.

The Approvals page lists every open request of a check that you can see, oldest first, and its menu entry counts the ones you may answer. You can answer there or on the page of the work.

An approval counts for one commit and for exactly what the request showed. A new commit asks again. A check about certain files, such as [High-risk files](closeout-policy.md#high-risk-files), keeps the approval while those files stay the same.

### Approve the pictures the agent made

An evidence check has the building agent record pictures or videos of its own work. The Agent pictures check shows them to you before the pull request opens. [Install the plugin](plugins.md#install-our-plugins) and add both checks to `.agents/closeout.yaml` on main:

```yaml
- id: visual-proof
  kind: evidence
  gate: beforePR
  media: [image, video]
  minimum: 2
  paths: ["src/dashboard/**"]
- id: look-at-the-pictures
  kind: agent-pictures
  gate: beforePR
  after: [visual-proof]
  config:
    evidence: visual-proof
    preview: true
```

- `evidence` names the evidence check, and `after` lists it too, so it runs first.
- `preview: true` adds the work's [live preview](closeout-policy.md#review-a-live-preview) to the request. The link opens only while the preview runs. A preview ends with the agent's run, and checks start after it, so the request usually says that the preview has stopped. You can still answer from the pictures.

The request shows the files in the order the agent recorded them, up to 41 things in one request. You can draw on a picture and add a note, and both go to the agent when you ask for changes.

The files count only for the commit they were recorded at. After every new commit the agent records them again and Paws asks again. If the work changes nothing under `paths`, the evidence check is skipped and nobody is asked. If files are missing, can't be read or the list is empty, the pull request stays blocked and Closeout says which of these it is.

### Delete copies that are on the pull request

Paws keeps every picture and video of finished work. A workspace admin can turn on **Delete copies that are on the pull request** in the workspace's Storage settings. It is off by default. Once a day, Paws then deletes its copy of a file when all of this is true:

- The issue has ended, and its pull request is merged or closed. If the code host doesn't answer, the copy stays.
- That pull request confirmed the upload of exactly this file, and Paws has its link.
- No other file or upload in Paws still needs it.

Files that a person sent back, and files whose upload failed, was skipped or is unclear, always stay. So do drawings and the history of every request. A deleted file keeps its name, size, check and commit in Paws, with the link to the pull request. Paws can't get it back.

### Compare pages before and after the work

The Screenshots check opens pages at the commit before the work and after it, on a desktop and a phone screen, and asks about each page that looks different. [Install the plugin](plugins.md#install-our-plugins), set the app's start command in `.agents/paws.yaml` as [Page speed](closeout-policy.md#page-speed) does, and add the check to `.agents/closeout.yaml` on main:

```yaml
- id: screens
  kind: screenshots
  gate: beforePR
  config:
    paths: ["/", "/reports"]
    ignoreSelectors: [".clock"]
    approval: human
```

- `paths` lists 1 to 20 pages.
- `ignoreSelectors` names parts of a page that always change. The pictures leave them out.
- With `approval: human`, the pull request waits for your answer. `approval: report` only saves the pictures with the work and never asks.

The request lists what changed and shows one before and after for each page and screen size, with the differences marked. A new or deleted page shows as one picture. You can draw on a picture and add a note, and both go to the agent when you ask for changes. If nothing looks different, Paws asks nobody. If a page doesn't open or two pictures can't be compared, the check blocks and names the page. After every new commit Paws compares the pages again, and asks again if they still differ.

## Resolve a verification question

Read the failed check and its output before choosing an action. When review rounds run out, the question lists the diff size of each round, so a change that kept growing shows at a glance. Paws asks the same question right after the first failed review when the diff has more than 1,000 changed lines and the issue can be split, and recommends splitting it. It asks for size once per issue. Paths that `.gitattributes` marks `-diff` or `linguist-generated` don't count. You can give the agent guidance, retry verification when the problem is resolved, or use the dashboard's available controls. If you bypass a check, supply the reason requested by Paws.

An agent can ask you to bypass a failed check that it can't fix. You then get this question right away with the agent's reason, and no fix turn or check runs while it waits. The bypass counts only after you approve it, and only for that commit. An answer to an agent's own question never bypasses a check, so Paws doesn't post a question that offers one.

## Follow merging

Only accepted work on a pull request that is ready for review can enter the merge queue. Drafts wait outside it until the [ready setting](configuration.md#pull-requests) takes effect or someone marks them ready. Paws waits for required CI and reviews. If the target branch moves or a reviewer requests changes, Paws follows your [merge settings](configuration.md#merging) and may ask the agent to fix or recheck the work.

When the pull request merges, Paws saves the parts listed under **Left for later** as follow-ups linked to the merged work. You can start or dismiss each one in Paws. If the work came from a tracker, Paws replies in the original session with links to the follow-ups. If no workspace member can take the work, the reply lists the parts as text.
