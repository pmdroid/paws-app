# Workflows

A workflow says what Paws does with a ticket, a schedule or a report, step by step, and where a person decides. It is a file in one of your repositories, so you change it with a pull request like any other code.

## Set up workflows

1. Install the **Workflows** plugin and the plugin that starts them, such as **Pylon**, under [**Workspace › Plugins**](plugins.md#install-a-plugin). The preview of a plugin lists the triggers and steps that it brings.
2. As an admin, open **Workflows › Settings** and choose the repository that holds your files. It has to be connected to this workspace.
3. Add a team with its people and repositories. Its name is also the name of its folder.
4. Put a file into that folder on the main branch.

Paws reads the files after each push, and every five minutes. **Workflows › Files** shows every file, the commit that Paws read and what is wrong with a file. **Read again** reads them at once.

Whoever can change the main branch of this repository decides what Paws does by itself, so protect it.

## Where files live

| File                                  | What it is for                                                                               |
| ------------------------------------- | -------------------------------------------------------------------------------------------- |
| `.paws/workflows/<team>/<name>.yaml`  | A workflow of one team. Only the people of the team and admins see its runs and decide them. |
| `default.yaml`, not in a team folder  | [What happens with issues](issue-flows.md), for every team                                   |
| `.paws/workflows/<team>/default.yaml` | What happens with issues of this team, instead of the one above                              |

Names use small letters, numbers and hyphens. When a file is wrong, Paws keeps using its last version that was right. Runs that already started finish with the version they started with.

## An example

This is the file `tickets.yaml` in the folder of a team, `.paws/workflows/<team>/`. A ticket comes from [Pylon](plugins.md#start-workflows-from-pylon), the background helper looks for the cause and writes a plan, and a person decides.

```yaml
title: Support tickets
trigger:
  - use: pylon/ticket
    with: { route: checkout }
repositories: [acme/shop]
steps:
  same:
    use: workflows/find-work
    takes: { report: trigger }
    optional: true
  look:
    use: workflows/investigate
    takes: { report: trigger }
    optional: true
  try:
    use: workflows/try
    when: look.unsure
    takes: { report: trigger, notes: [look] }
    optional: true
  plan:
    use: workflows/plan
    takes: { report: trigger, notes: [same, look, try] }
  decide:
    use: paws/decision
    title: Look at the plan
    with:
      choices: { start: Start work, later: Save for later, dismiss: Dismiss }
    takes: { show: plan, notes: [same] }
    says:
      asking: Somebody has to read the plan
  start:
    use: paws/start-work
    when: decide.start
    takes: { proposal: decide }
  save:
    use: paws/save-work
    when: decide.later
    takes: { proposal: decide }
```

## Triggers

`trigger` lists up to five ways to start. All of them have to give the same kind of thing, so a ticket and a schedule can't share a file. Each schedule in the list starts its own run.

| Trigger         | Starts when                                                                              | Settings                                                                           |
| --------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `pylon/ticket`  | [Pylon](plugins.md#send-tickets-to-paws) sends one                                       | `route`                                                                            |
| `paws/issue`    | Somebody hands an issue to Paws, see [Choose what happens with an issue](issue-flows.md) | `label`, `from`                                                                    |
| `paws/schedule` | The time comes                                                                           | `every: day` or `week`, `at` such as `"08:00"`, `day` such as `monday`, and `zone` |

## Steps

Each step has a name of your choice and says with `use` what it does. A file has up to 30 steps. `repositories` names the ones that its steps may use, and a team's file can only name repositories of that team. Without `repositories`, its steps may use all of them.

- `takes` hands over what came before: `trigger`, or the name of another step. A step starts when everything that it takes is there, so the order in the file doesn't matter, and steps that don't need each other run at the same time.
- `with` holds the settings of the step.
- `when` runs a step only after a certain choice, such as `decide.start`. A list means that any of them is enough. Steps that weren't chosen are skipped.
- `title` is the name of the step on the page of the run, up to 80 characters. Without it the step has the title of its plugin.
- `says` gives other words for what a step says about itself, up to 120 characters a line. It can only name states that the step has, such as `asking` of `paws/decision`, and use only their facts, such as `{ready}`. What a state means and who has to act stay as they are.
- `optional: true` lets the run go on when the step fails. Without it, a failed step holds the run up until somebody presses **Retry**. After an optional step, `when: look.failed` runs a step only if `look` failed.

| Step                                                                 | What it does                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `paws/decision`                                                      | Asks a person. `choices` names the buttons, at least one.                                                                      |
| `paws/start-work`, `paws/save-work`                                  | Starts a coding agent with the plan, or saves the plan as work for later. That work takes [a flow of its own](issue-flows.md). |
| `paws/report`                                                        | Keeps a text as the result of the run                                                                                          |
| `paws/implement`, `paws/closeout`, `paws/pull-request`, `paws/merge` | Take an issue from the agent to the merge. Only a file [for issues](issue-flows.md) has them.                                  |
| `workflows/find-work`                                                | Looks for work that already covers the same                                                                                    |
| `workflows/investigate`                                              | Lets the helper look for the cause in the code. Its ways are `sure`, `unsure` and `missing`.                                   |
| `workflows/try`                                                      | Lets a coding agent try it on a [virtual machine](#virtual-machines)                                                           |
| `workflows/plan`, `workflows/answer`                                 | Writes a plan for the coding agent, or an answer that a person can send                                                        |
| `workflows/route`                                                    | Goes different ways by the severity of a report                                                                                |
| `workflows/failed-checks`, `workflows/review-findings`               | Counts what went wrong since the last run of a schedule                                                                        |
| `workflows/summary`                                                  | Puts the counts into one text                                                                                                  |
| `issue-match/check`                                                  | Says how sure a model is that a change does what [its issue](issue-flows.md#compare-a-change-with-its-issue) asks for          |

Steps that write or look for something use the [background helper](configuration.md#background-helpers). An admin has to choose its provider first. It answers up to 100 questions of workflows a day.

### Choose the model of a step

A step that asks the background helper takes the provider and the model that an admin chose. To use others, name them in the file:

```yaml
match:
  use: issue-match/check
  with: { provider: openrouter, model: anthropic/claude-haiku-4.5 }
  takes: { issue: trigger, change: closeout }
```

- With `model` alone the step stays with the provider of the helpers. `provider` needs a `model` too.
- The workspace needs an API key for that provider, and the background helpers have to be on. Every question counts toward their monthly limit.
- Paws never takes another model instead. When the provider, the key or the model is gone, **Workflows** says so and a run with this step doesn't start. A step with `optional: true` only fails by itself.

## Decide

**Workflows** in the menu counts the runs that wait for you. Open one to see its steps, what each one found and the text to decide on. You can change the text and the repository before you press a button, and say that it belongs to work that already exists. **Notes for you** are for people only and never reach the coding agent.

- **Plan again** asks the helper for a new text. You can say what should be different.
- **Write it yourself** shows up when the helper is off, failed or has no tokens left this month.
- **Retry** runs a failed step again.
- When the plugin of a step is off, is not installed or misses a setting, the step waits. It goes on by itself once an admin has set the plugin up.
- When a step may have changed something outside of Paws and no answer came, Paws doesn't try again by itself. Look there first. Then press **It worked** or **Retry**.
- **Stop** ends the run.

If somebody else was faster, Paws saves nothing and shows you the newer state. A step that changes something outside of Paws only runs after a person chose it.

## Virtual machines

A step such as `workflows/try` starts a virtual machine, which costs money and runs commands. It is off for every team. An admin sets it under **Workflows › Settings**:

- **Off**: the step fails, and with `optional: true` the run goes on without it.
- **Ask first**: somebody of the team presses **Start the virtual machine** or **Continue without it**.
- **Automatic**: Paws starts it by itself, but only for a step with a `when` that names a choice, such as `look.unsure`. Every other one still asks.

Such a machine works for up to 60 minutes. A workspace has at most two of them at once and ten a day. Paws deletes it afterwards and takes no change from it. Read [what this means for security](security-considerations.md#virtual-machines-for-workflows) first.
