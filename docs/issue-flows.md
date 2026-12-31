# Choose what happens with an issue

When you hand an issue to Paws, it takes a flow: the steps from the issue to the merge. Without any setup an agent works on it, Closeout checks the change, Paws opens a pull request and merges it once everything passed.

You can change that with files in your configuration repository, the repository that holds the workflows of your workspace. They work the same for Linear, Jira and GitHub Issues. Work that you write yourself under **New work** isn't an issue of a tracker, so it takes none of these files.

## Which flow an issue takes

Paws looks in this order and takes the first one that fits:

1. **A label.** A file that names a label takes the issues that have it.
2. **`default.yaml`.** It takes every issue that no label sends elsewhere.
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

The page of the issue shows its flow, why it took it and what it waits for. A label that changes later doesn't change the flow of an issue that already has one.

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

A flow for issues has all four, once each and in this order, with nothing between them. The run shows which of them the issue is at. A commit that goes back to the agent or to Closeout opens the steps behind it again. Other steps can stand before `paws/implement` or after `paws/merge`. A step after the merge runs only when something was merged. Which agent works on an issue, and who reviews it, stays in [`paws.yaml`](configuration.md#choose-the-agents-in-pawsyaml).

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

While the issue waits, Paws puts a link to its page on the issue in your tracker. Everybody who can see the work and may start work in Paws can decide. With a file from the folder of a team, the people of the team and admins decide. They can also change the text that the agent gets.

- **Start work** starts the agent. The costs stay with the person who handed the issue over.
- **Not now** closes the work in Paws. Hand the issue over again when you want it after all.
- When the text of the issue changes before somebody decided, Paws asks again with the new text.
- When the issue is closed, the question goes away.
- Sub-issues wait with their parent and start together with it.

**Start** in the dashboard and a request from a connected app can't go around the question. If the person who handed the issue over can't start work any more, the page says so, and somebody else hands it over again.

## Change a flow

Paws reads the files only from the main branch of the configuration repository. A pull request there that changes one of these files always needs a person's approval, also when [`merge.rule_files`](closeout-policy.md#choose-who-approves-rule-files) leaves other files to the checks.

An issue that already started finishes with the version that it started with. When a file is wrong, Paws keeps using its last version that was right. A new file that was never right takes its issues but starts none of them, and each issue says so. If Paws can't even read the label in a new file, its issues take the next flow that fits.
