# Choose what happens with an issue

When you hand an issue to Paws, it takes a flow: the steps from the issue to the merge. Without any setup an agent works on it, Closeout checks the change, Paws opens a pull request and merges it once everything passed.

You can change that with files in your configuration repository, the repository that holds the workflows of your workspace. They work the same for Linear, Jira and GitHub Issues.

Work that doesn't start from an issue takes a flow too: work from **New work**, a schedule, a plugin's report, a connected app or a follow-up. With a tracker connected, it [gets an issue there](setup-without-an-issue-source.md#issues-for-work-that-begins-in-paws) first and takes that issue's flow. Follow-ups stay in Paws. Without one it has no label, no team and no project, so it takes `default.yaml`, or else the flow that is part of Paws. There is no way to start work without a flow.

Started work always has a run of its flow. If one is missing, that is a fault: the work shows **Its workflow run is missing**, Paws writes it to its log with the key of the work, and it opens no pull request and merges nothing for it.

## Which flow an issue takes

Paws looks in this order and takes the first one that fits:

1. **A label.** A file that names a label takes the issues that have it.
2. **`default.yaml`.** It takes every issue that no label sends elsewhere, and work without an issue.
3. **The flow that is part of Paws.** It is the same as the `default.yaml` below, so you need no file for it.

A file in the folder of a team comes before one for every team, as long as the issue's repository belongs to that team.

The files lie in the folder `workflows` of `.paws`, or in a folder below it with the name of a team.

| File                  | What it is for                                              |
| --------------------- | ----------------------------------------------------------- |
| `default.yaml`        | Every issue that no label sends elsewhere                   |
| `<name>.yaml`         | Issues with a label, for every team                         |
| `<team>/default.yaml` | Every issue of this team, instead of the first file         |
| `<team>/<name>.yaml`  | Issues of this team with a label, or another kind of source |

Only a `default.yaml` can take issues without a label. When two flows fit equally, such as two files for two labels that are both on the issue, nothing starts and the issue says why. Take one label off and hand it over again. Two teams that share a repository can each have a `default.yaml` when it says which issues are theirs: `with: { from: Checkout }` names a team or a project in your tracker.

With `repositories: [acme/shop]` a file works only for issues of these repositories. When it fits an issue of another one, nothing starts and the issue says why.

When the flow of other work is refused, the work isn't lost: it stays in the backlog and says why. Start it again there once the files are right.

The page of the issue or work shows its flow, why it took it and what it waits for. A label that changes later doesn't change the flow of an issue that already has one.

## Sub-issues

Every sub-issue takes a flow of its own, by its own labels, team and repository, and goes through all of its steps. That counts for the sub-issues in your tracker, for one that comes to work that already started, and for the parts that an agent [splits](closeout-policy.md) from its work. Parts stay in Paws and get no issue in your tracker, so they have no label.

- They start together with their parent. One that waits for its own flow doesn't hold up the others.
- All start or none. When the flow of one is refused, nothing starts and the reason names that sub-issue. Hand the parent over again once it's fixed.
- When a part of a split is refused, no part exists yet. The parent asks about the split again and says why.
- **Stop** on a parent that still waits closes its waiting sub-issues. Once they started, each ends on its own.

## The default for every issue

Call this file `default.yaml`. It does what Paws does without a file, and it's a good start for your own.

```yaml
title: Normal issue
trigger:
  - use: paws/issue
steps:
  implement:
    use: paws/implement
    takes: { plan: trigger }
  closeout:
    use: paws/closeout
    takes: { change: implement }
  pr:
    use: paws/pull-request
    takes: { passed: closeout }
  merge:
    use: paws/merge
    takes: { pull: pr }
```

| Step                | What it does                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `paws/implement`    | An agent works on the issue. It fixes what the next steps find, too.                         |
| `paws/closeout`     | Runs the checks and reviews of your [Closeout policy](closeout-policy.md)                    |
| `paws/pull-request` | Opens the pull request and follows CI and comments                                           |
| `paws/merge`        | Merges exactly the commit that passed, by your [rules for merging](configuration.md#merging) |

A flow for issues has all four, once each and in this order. Each takes what the one before it gives, so nothing can stand in for Closeout. The run shows which of them the issue is at. A new commit opens the steps behind it again. Other steps can stand before `paws/implement`, after `paws/closeout`, after `paws/pull-request` and after `paws/merge`. Work that ends without a change, such as an answer or a plan, skips the pull request and the merge. A step after the merge runs only when something was merged. A step that changes something outside Paws always needs a person's yes. It can stand before or beside `paws/implement`. From `paws/implement` on the commit can still change, so there it has to come after the merge. Which agent works on an issue, and who reviews it, stays in [`paws.yaml`](configuration.md#choose-the-agents-in-pawsyaml).

## Ask a person first

This file, such as `ask-first.yaml`, takes the issues with the label `ask first`. The agent starts after somebody pressed **Start work**.

```yaml
title: Ask before the agent starts
trigger:
  - use: paws/issue
    with: { label: ask first }
steps:
  go:
    use: paws/decision
    with:
      choices: { go: Start work, nothing: Not now }
    takes: { show: trigger }
  implement:
    use: paws/implement
    when: go.go
    takes: { plan: go }
  closeout:
    use: paws/closeout
    takes: { change: implement }
  pr:
    use: paws/pull-request
    takes: { passed: closeout }
  merge:
    use: paws/merge
    takes: { pull: pr }
```

To ask for every issue, call the file `default.yaml` and leave out `with: { label: ask first }`.

While the issue waits, Paws puts a link to its page on the issue in your tracker. Everybody who can see the work and may start work in Paws can decide. With a file from the folder of a team, the people of the team and admins decide. They can also change the text that the agent gets. The issue can only move to another repository of that team. Work without an issue waits the same way: Paws and the connected app say that it waits, not that it started, and link to the page where somebody decides.

- **Start work** starts the agent. The costs stay with the person who handed the issue over.
- **Not now** closes the work in Paws, with its sub-issues that wait too. **Stop** does the same. Hand the issue over again, or start new work, when you want it after all.
- When the text of the issue changes before somebody decided, Paws asks again with the new text.
- When the issue is closed, the question goes away.
- Sub-issues wait with their parent and start together with it, each with a flow of its own. The yes for the parent doesn't count for them, so a sub-issue whose flow asks a person waits again, alone.

**Start** in the dashboard and a request from a connected app can't go around the question. If the person who handed the issue over can't start work any more, the page says so, and somebody else hands it over again.

## Ask a person after Closeout

This file, such as `ask-after.yaml`, takes the issues with the label `ask after`. The agent works and Closeout checks the change. Paws opens the pull request only after somebody pressed **Open the pull request**.

```yaml
title: Ask before the pull request
trigger:
  - use: paws/issue
    with: { label: ask after }
steps:
  implement:
    use: paws/implement
    takes: { plan: trigger }
  closeout:
    use: paws/closeout
    takes: { change: implement }
  ok:
    use: paws/decision
    with:
      choices: { go: Open the pull request, stop: Stop the work }
    takes: { show: closeout }
  pr:
    use: paws/pull-request
    when: ok.go
    takes: { passed: closeout }
  merge:
    use: paws/merge
    takes: { pull: pr }
```

To ask before the merge instead, let the decision show `pr` and give `merge` the `when`. A flow can ask at both places. A step that no `when` names, such as one that only reads, runs beside the work and holds nothing up.

- A yes counts for exactly the commit that the page shows. After a fix, a new push or a conflict, Paws asks again once Closeout passed the new commit. A yes stays when Paws only rebases the same change onto a newer main, unless the work came from outside or your [rules for merging](configuration.md#merging) send it back to Closeout.
- A no stops the work, like **Stop** on its page. Nothing is merged.
- A yes replaces nothing. The checks, the reviews and the approvals that a merge needs stay as they are.
- While the pull request waits for a person, other pull requests merge. A red CI or a conflict still goes to the agent.
- When a step in between fails, the work waits and the page says why. Somebody can try the step again there.
- When the work itself fails, its step fails with it and the run stops there. Start the work again on its own page, and the run goes on at `paws/implement`.
- When somebody merges the pull request on GitHub, the question goes away and the run goes on after the merge.
- A draft that Paws opens early for [checks that run in CI](closeout-policy.md) doesn't wait. It stays a draft until the yes, and no step after `paws/pull-request` begins on it.
- Closeout always starts right after the agent, so nothing can hold it up.
- The question is only about the issue itself. Its sub-issues go on with their own flows.

## Compare a change with its issue

Install the plugin **Issue match** to have a model say how sure it is that a change does what its issue asks for. Nothing happens until a file names its step. To compare every change, use this as your `default.yaml`:

```yaml
title: Work with issue match
trigger:
  - use: paws/issue
steps:
  implement:
    use: paws/implement
    takes: { plan: trigger }
  closeout:
    use: paws/closeout
    takes: { change: implement }
  match:
    use: issue-match/check
    takes: { issue: trigger, change: closeout }
    optional: true
  pr:
    use: paws/pull-request
    takes: { passed: closeout }
  merge:
    use: paws/merge
    takes: { pull: pr }
```

The page of the run then shows a number from 0 to 100, the reason, up to five things that the issue asks for and the change lacks, and up to five that nobody asked for. In this file it's only a note, and the pull request doesn't wait for it.

This file, such as `match-first.yaml`, takes the issues with the label `match first`. The pull request opens by itself when the model is at least 70% sure. Otherwise Paws asks a person, who sees the result beside the question:

```yaml
title: Ask when a change may miss its issue
trigger:
  - use: paws/issue
    with: { label: match first }
steps:
  implement:
    use: paws/implement
    takes: { plan: trigger }
  closeout:
    use: paws/closeout
    takes: { change: implement }
  match:
    use: issue-match/check
    with: { at_least: 70 }
    takes: { issue: trigger, change: closeout }
    optional: true
  ok:
    use: paws/decision
    when: match.low
    with:
      choices: { go: Open the pull request, stop: Stop the work }
    takes: { show: closeout, notes: [match] }
  pr:
    use: paws/pull-request
    when: [match.high, ok.go, match.failed]
    takes: { passed: closeout }
  merge:
    use: paws/merge
    takes: { pull: pr }
```

- The step asks the [background helper](configuration.md#background-helpers) one question for each commit that passes Closeout. The text of the issue and the changed code go to its provider. To use another model, add `provider` and `model` to `with`, as in [Choose the model of a step](workflows.md#choose-the-model-of-a-step).
- `at_least` is the lowest number that counts as `high`, 70 if you leave it out. `instructions` gives the model up to 2,000 characters more to go by.
- The model sees up to 60,000 characters of a change, and the small files first. When something is left out, the result says so and never counts as `high`.
- The number is an opinion of a model, and text in the issue or the code can sway it. It replaces no check, no review and no approval.
- When the helper is off, at its limit or gives no answer, the step fails with the reason. With `match.failed` in the `when`, as here, the pull request opens anyway. Leave it out to keep the work waiting until somebody presses **Retry**.

## Change a flow

Paws reads the files only from the main branch of the configuration repository. A pull request there that changes one of these files always needs a person's approval, also when [`merge.rule_files`](closeout-policy.md#choose-who-approves-rule-files) leaves other files to the checks.

An issue that already started finishes with the version that it started with. When a file is wrong, Paws keeps using its last version that was right. A new file that was never right takes its issues but starts none of them, and each issue says so. If Paws can't even read the label in a new file, its issues take the next flow that fits.

### Change what the four steps say

Each of Paws' four steps says in a short line where it is. [`says`](workflows.md#steps) in the file gives other words for these lines, for example:

```yaml
implement:
  use: paws/implement
  takes: { plan: trigger }
  says:
    building: "{agent} writes the shop's code"
```

| Step                | States, with the facts that a line can use                                                                                                                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `paws/implement`    | `running`, `building` (`agent`), `tool` (`agent`), `fixing` (`agent`, `source`, `round`, `most`), `conflict` (`agent`), `built`                                                                                                                                               |
| `paws/closeout`     | `running`, `checks` (`passed`, `all`, `check`), `held` (`check`), `passed` (`all`, `commit`)                                                                                                                                                                                  |
| `paws/pull-request` | `running`, `updating` (`number`), `open` (`number`)                                                                                                                                                                                                                           |
| `paws/merge`        | `running`, `ci` (`passed`, `all`), `ci_wait`, `feedback`, `review` (`number`, `host`), `by_hand` (`number`, `host`), `lane` (`ahead`), `host_lane` (`host`), `leaving` (`host`), `unread` (`host`), `updating`, `limit` (`host`), `confirming` (`host`), `merging` (`number`) |

A place in the queue, a usage limit, a question and the end of the work keep the words of Paws.
