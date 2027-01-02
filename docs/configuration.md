# Configuration reference

Paws has two kinds of configuration:

- [Environment variables](#environment-variables), read once at startup, usually from `PAWS_HOME/https.env`. Change one and restart Paws.
- [Settings](#settings), saved in the database and changed on the Settings pages of the dashboard by a workspace admin. Every Paws process that shares the database reads a save on its next use.

Every repository needs a valid `.agents/paws.yaml` on `origin/main` before Paws starts work. Paws holds new work in that repository until the file is present and valid. It also [names the agents](#choose-the-agents-in-pawsyaml) that work there.

The [Closeout policy](closeout-policy.md) of each repository, `.agents/closeout.yaml` on `origin/main`, sets the checks and the [fix budgets](#closeout-retry).

## Environment variables

| Variable                                      | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Default                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| `PAWS_HOME`                                   | The data folder: secrets, PGlite, TLS files and evidence.                                                                                                                                                                                                                                                                                                                                                                                                          | `~/.paws`                    |
| `PAWS_HOST`                                   | The address the dashboard and API listen on.                                                                                                                                                                                                                                                                                                                                                                                                                       | `127.0.0.1`                  |
| `PAWS_PORT`                                   | Their port, a whole number from 0 to 65535; anything else stops startup.                                                                                                                                                                                                                                                                                                                                                                                           | `8787`                       |
| `PAWS_PUBLIC_URL`                             | The public HTTPS origin people and webhooks reach Paws on, used in setup links, sign-in callbacks and links Paws posts.                                                                                                                                                                                                                                                                                                                                            | None                         |
| `PAWS_SIGN_IN`                                | `github` opens the [public dashboard](workspace-access.md) for invited GitHub accounts and requires `PAWS_PUBLIC_DASHBOARD=1`. `local` opens a new Paws [for one owner on this computer](workspace-access.md#open-paws-on-your-own-computer) without sign-in or the public dashboard. Any other value stops startup.                                                                                                                                               | `github`                     |
| `PAWS_DATABASE_URL`                           | A Postgres server ([Database](postgres.md)).                                                                                                                                                                                                                                                                                                                                                                                                                       | PGlite in `PAWS_HOME/pglite` |
| `PAWS_ROLE`                                   | What this process starts when several share a database ([role](postgres.md#web-and-worker-processes)): `web` serves the HTTP, webhooks and runners; `worker` runs intake, admission, runs, recovery and delivery, with only a loopback `/health`; `all` does both. A `worker` opens no runner listener and signs runner commands with the key `web` or `all` created, read from the shared database. Any other value stops startup.                                | `all`                        |
| `PAWS_STORAGE`                                | `shared` makes Paws check for a Postgres server, `PAWS_SECRET_KEY` and an S3-compatible bucket before it starts, and never falls back to PGlite or a key file in `PAWS_HOME` ([Shared storage](postgres.md#shared-storage)). `local` keeps the key and files in `PAWS_HOME`. Any other value stops startup.                                                                                                                                                        | `local`                      |
| `PAWS_PLUGINS`                                | `off` starts Paws without any installed plugin. Use it when a plugin keeps Paws from starting or slows it down, then remove the plugin. A plugin that fails to load on its own is left out and named in the prerequisite checks under Workspace › Health. A plugin that Paws uses but that isn't installed is named there too, and its work waits until an admin installs its package under Workspace › Plugins. Any other value than `on` or `off` stops startup. | `on`                         |
| `PAWS_HOOT_WORKSPACE_ID`                      | The Paws workspace where the installed Hoot plugin can start work for a linked member.                                                                                                                                                                                                                                                                                                                                                                             | Unset                        |
| `PAWS_HOOT_CREATES`                           | Set to `paws_work` for Hoot. Work waits for a person to merge it.                                                                                                                                                                                                                                                                                                                                                                                                  | `paws_work`                  |
| `PAWS_HOOT_CALLBACK_URL`                      | The exact HTTPS address of Hoot's `/auth/paws/callback`. Also set `PAWS_PUBLIC_URL` to the HTTPS origin of Paws.                                                                                                                                                                                                                                                                                                                                                   | Unset                        |
| `PAWS_HOOT_TOKEN_SHA256`                      | The lowercase hexadecimal SHA-256 digest of `paws-hoot-token-v3`, the workspace ID, callback URL and service token in that order, separated by NUL bytes. Keep the token only in Hoot.                                                                                                                                                                                                                                                                             | Unset                        |
| `PAWS_GITHUB_REPOS`                           | Startup repositories, comma-separated `owner/repo` (`acme/api,acme/web`). An entry that is not `owner/repo` stops startup. Workspaces choose theirs on the GitHub page.                                                                                                                                                                                                                                                                                            | None                         |
| `PAWS_MAX_AWAKE_MS`                           | The Implementation [time limit](#time-limits) in milliseconds when none is saved.                                                                                                                                                                                                                                                                                                                                                                                  | 3 hours                      |
| `PAWS_WEBHOOKS`                               | `1` or `true` turns on the inbound `/webhooks/*` routes and takes Linear events from webhooks; `0` or `false` leaves them off and polls Linear. A GitHub webhook secret alone also turns the routes on, for GitHub events. `PAWS_WEBHOOK_URL` turns on webhooks from every tracker unless this is `0` or `false`. It wins over the webhook setting saved with the Linear source. Its old name, `LINEAR_WEBHOOKS`, isn't read.                                      | Off                          |
| `PAWS_RUNNER_NETWORK_PORT`                    | The port for cloud VMs at this computer's address in a network plugin such as Tailscale, `8791` by default ([Paws reachable only on Tailscale](create-vm.md#paws-reachable-only-on-tailscale)).                                                                                                                                                                                                                                                                    |
| `PAWS_WEBHOOK_PORT`                           | Only with `PAWS_SIGN_IN=local`, and required there for webhooks: a second port on `127.0.0.1` that takes only signed webhooks ([Let webhooks in](standalone.md#let-webhooks-in)). It needs `PAWS_WEBHOOK_URL`.                                                                                                                                                                                                                                                     | Off                          |
| `PAWS_WEBHOOK_URL`                            | The public `https:` origin that GitHub, Linear, Jira and Sentry send webhooks to, such as a tunnel to `PAWS_WEBHOOK_PORT` ([A public address for webhooks](webhook-address.md)). Plugin pages show their webhook addresses from it. Unset, they use `PAWS_PUBLIC_URL`, except in a local Paws.                                                                                                                                                                     |                              |
| `LINEAR_TEAM`                                 | Narrows the backstop intake poll to the Linear team with this key. Unset, Paws polls every team it's delegated in.                                                                                                                                                                                                                                                                                                                                                 | None                         |
| `LINEAR_TEAM_ID`                              | Narrows the backstop intake poll to the Linear team with this ID.                                                                                                                                                                                                                                                                                                                                                                                                  | None                         |
| `LINEAR_APP_USER_ID`                          | The Linear app user Paws acts as. Delegate issues to this user to start work.                                                                                                                                                                                                                                                                                                                                                                                      | None                         |
| `LINEAR_ORGANIZATION_ID`                      | The only Linear workspace this Paws accepts an installation from.                                                                                                                                                                                                                                                                                                                                                                                                  | Any                          |
| `LINEAR_ACCESS_TOKEN`, `LINEAR_REFRESH_TOKEN` | A Linear app token and refresh token that connect the Linear plugin without the browser.                                                                                                                                                                                                                                                                                                                                                                           | None                         |

[Workspace access](workspace-access.md) and [runner enrollment](runner-enrollment.md) describe the variables for a public dashboard and the runners' own address.

### `paws install secrets`

Install the control plane from the package ([README](../README.md#install-the-control-plane-from-the-package)).

`bun run paws install secrets` asks for nothing. It prints the public URL from `PAWS_PUBLIC_URL` and the setup link. Before the first start, it tells you to start Paws and run `paws setup-link`. For GitHub sign-in it also prints the callback URL to register on the [GitHub App](github-app.md#create-the-app), `<PAWS_PUBLIC_URL>/auth/github/callback`. It leaves existing secrets alone. [Enter the App credentials](github-app.md#configure-paws) through the private setup link or update them in **Workspace › Plugins › GitHub**.

Set the [Linear plugin](setup-without-an-issue-source.md#connect-linear-later) OAuth client ID, OAuth client secret and webhook signing secret in **Workspace › Plugins › Linear**. Paws reads these three values only from the saved settings.

A public dashboard also needs `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`. Paws checks the pair at startup against the public URL hostname. Runners use this address too. `PAWS_RUNNER_ENROLLMENT_HOST` and `PAWS_RUNNER_ENROLLMENT_URL` give them an address of their own, so they join and work without reaching the dashboard ([A private enrollment address](runner-enrollment.md#a-private-enrollment-address)). On SIGHUP Paws checks the new pair: a valid pair is served without a restart, and a broken one keeps the current certificate and writes one journal line naming the problem.

`PAWS_PUBLIC_TLS=proxy` is for a public dashboard behind a proxy that terminates HTTPS. Paws then serves plain HTTP, takes `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH` only for a private enrollment address, and reads the client address for the sign-in limits from the last `X-Forwarded-For` entry. Any other value fails startup. See [Behind a proxy](workspace-access.md#behind-a-proxy).

## Deployment defaults

Set `PAWS_DEFAULT_CI_FIX_ATTEMPTS`, from 1 to 10, in the Paws service environment to change how often Paws asks an agent to fix red CI, and restart Paws to apply it. The default is `3`, and Paws reports an invalid value at startup. On Render, deploy the service after changing an environment variable. It isn't a saved setting, so the Settings API refuses to change it. [Repository settings](closeout-policy.md#configure-a-repository-in-agentspawsyaml) override it.

## Choose the agents in paws.yaml

Paws takes every agent from the repository that it changes, or from the folder on this computer: from [`.agents/paws.yaml`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) in it, as committed on the repository's main branch or on the folder's branch. There is no setting for it in the dashboard, and **New work** has no agent to choose. Two agents have a part in each piece of work: the implementer does it, and the reviewer reviews its changes.

The smallest file names the two agents and [where the work's VMs run](create-vm.md#choose-providers-for-a-repository):

```yaml
version: 1
agents:
  implementer:
    agent: claude
  reviewer:
    agent: codex
vm:
  providers: [host]
```

- `agent` is the ID of an [installed](plugins.md) coding agent: `claude`, `codex` or `opencode`. `model` and `effort` are optional; without them the agent uses its own default.
- `provider` is optional and names the [inference provider](plugins.md#choose-the-provider-of-an-agent) that runs the agent's models, such as `anthropic`. Without it the agent uses the provider that an admin chose for it. You sign in to a provider with a plan or an API key under [Settings › Agent accounts](runner-enrollment.md#sign-in-to-agent-accounts). If you have both at one provider, the plan pays. The key isn't used when the plan's limit is reached.
- When the file names an agent or a provider that isn't installed, Paws installs it if it is one of [our own plugins](plugins.md#install-our-plugins). For any other plugin, work waits until an admin installs it.
- The implementer and the reviewer must use different models, also when they are different agents. With only Claude, give the reviewer another model, such as `claude-sonnet-5-6`.
- A change to the file applies to new work once it is on the main branch or, for a folder, on the folder's branch. Paws needs no restart. Work that already started keeps its agents and providers, also while it waits for a plan login or key.
- Paws doesn't pick another agent for a run when something is wrong. If the file is missing or invalid, names no agents or names one that Paws can't install, work that needs it waits and says what to change.
- When an account of the reviewer reaches its usage limit or is signed out, reviews go on with another account of that agent that may do the work. Without one they wait until it is available again. [How checks and reviews run](closeout-policy.md#how-checks-and-reviews-run) has the details.

This file mixes providers:

```yaml
agents:
  implementer: { agent: claude, model: opus } # Claude's own provider
  reviewer: { agent: codex, provider: openai, model: gpt-6.2-sol, effort: medium }
  presets:
    small:
      implementer: { agent: opencode, provider: anthropic, model: claude-sonnet-4-6 }
      reviewer: { agent: codex, provider: openrouter, model: openai/gpt-6.2-sol }
```

A plan works only with its own agent: the Claude plan with Claude, the ChatGPT plan with Codex. An API key works with every agent that can use the provider. Claude at Anthropic, Codex at OpenAI and OpenCode with one of its plans have no limits. Every other combination has these:

- The entry must name one of the provider's models in `model`, and can't set `effort`.
- Claude can write code but can't review.
- Claude and Codex start a new session for each turn. OpenCode continues its session.
- The agent's maker may not support the model. Paws shows a note on the work when it knows that.

## The session line in commits

Every commit that Paws makes for a piece of work ends with a `Paws-Session` line, in the same block as `Co-authored-by`. All commits of that work, and the commit that merges it, have the same line, so you can find the work behind a commit.

```text
Retry the webhook when the tracker answers 429

Co-authored-by: Ada <ada@example.com>
Paws-Session: 01KDEXAMPLE0000000000000
```

The line holds only the ID of the work, never the address of your Paws.

- To open the work, add the ID to `/dashboard/issues/` on your Paws. The page needs a sign-in, and a person without access to the work sees that it wasn't found.
- An agent passes the ID to its `session_read` tool to read what was done and why.

To leave the line out, add this to the repository's `.agents/paws.yaml`:

```yaml
commits:
  session_line: false
```

A change applies to work that starts after it.

## Settings

Workspace admins change settings under **Workspace** in the dashboard. Invalid saved settings stop startup with what to change. A saved section this Paws does not know, such as one a newer or older build wrote, does not stop startup: Paws ignores it and journals its name.

A setting without a control on its page is described by what it does and marked "set through the Settings API": an admin's `PUT` to the page's `/api/settings/…` endpoint saves it.

### Pull requests

Set the ready-for-review policy for a repository in `.agents/paws.yaml` on main. This example waits for Closeout to accept the work, CI to pass and 15 minutes without a new comment or push.

```yaml
version: 1
merge:
  ready_for_review:
    mode: green_and_quiet
    quiet_minutes: 15
```

| Mode              | When the draft becomes ready                                                                               |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `green_and_quiet` | After CI passes and the quiet period ends. Set `quiet_minutes` from 1 to 120 or omit it to use 10 minutes. |
| `checks_passed`   | As soon as Closeout accepts the work.                                                                      |
| `never`           | Someone marks the pull request ready on the code host.                                                     |

Only `green_and_quiet` accepts `quiet_minutes`. Omitting `merge.ready_for_review` selects `green_and_quiet` with a 10-minute quiet period. A draft that conflicts with main gets no pull request CI on GitHub, so `green_and_quiet` sends it back to its agent to rebase. The policy applies to all contributors and scheduled work. Changes apply to drafts still waiting for review. Required checks and reviews still gate the merge.

To run a command in pull request CI, set `run_in: ci` and `ci` on that command in [the Closeout policy](closeout-policy.md).

### Plugins

A plugin that an admin [installed](plugins.md) runs at once, or [after a restart](plugins.md#which-plugins-need-a-restart) for some kinds. There is no switch to turn on first. A repository's `.agents/paws.yaml` can choose plugins under `plugins` and set a plugin's settings under `plugin_settings`. If it names one of our own agents or providers that isn't installed, Paws installs that one. It can't install any other plugin or load code.

### Merging

Workspace › Merging. Every item uses these choices. A save applies to items that start from then on unless a setting says otherwise.

- **Merge order**: how pull requests in one repository merge. **Merge queue: one pull request at a time, in order** (default) merges through Paws' merge lane. **Merge each pull request when its CI is green** merges each one on its own green CI. Whatever the order, a pull request whose base branch has a GitHub merge queue always merges through it: Paws adds it to the queue once its checks pass and follows it until GitHub merges it or takes it out. Paws checks whether the base branch has a queue at most every 10 minutes, and a merge GitHub refuses because it must go through the queue is added to the queue on the next step.
- **When main moved before the merge**:
  - **Always update the branch and wait for CI** (default): rebase onto main, and the new head merges once its CI is green. Closeout does not run again; the new head carries Closeout's acceptance of the head it was rebased from. GitHub rebases the pull request, guarded by the head the lane read and the same `patch-id` check. A conflict GitHub reports goes back to the agent like a rebase conflict; any other refusal falls back to the runner rebase, and the journal says why.
  - **Update and re-test only when main changed the same files or package**: when main's new commits touch none of the pull request's files, grouped by the repository's package roots, merge without a rebase. When they do, or when GitHub requires branches to be up to date before merging, rebase and wait for CI.
  - **Merge on green CI without updating the branch onto main**: a pull request behind main merges once its own CI is green. Main's new commits aren't tested together with the change; GitHub still refuses a pull request that conflicts. When GitHub requires branches to be up to date, the branch is updated first.
  - **Always update the branch and run Closeout again**: rebase and run Closeout on the new head before it can merge.

  A changed Closeout policy sends a carried head back through Closeout under every choice.

- **Merge lanes** decide which items wait for each other under the merge queue order. Each repository, Linear project and person who delegated the issue has its own lane, so each person has a lane in each project. An issue without a project merges on its own, so it never waits behind another item's merge; an overlap hold on shared files still applies. An item keeps the lane it joined with while it holds its place, and queue messages name the project ("Second in the acme/monorepo queue for Billing"). Lanes in one repository merge one after another; later lanes follow **When main moved before the merge** when an earlier merge changes main. The page shows the lanes of the work in the merge queue now.
- **Merges at once in a lane**: 1 (default), 3 or 5; the Settings API takes any whole number from 1 to 5. A task behind the head of the lane merges alongside it only when its pull request is green on its own head and changes none of the files of the tasks ahead of it. When two or more pull requests of a lane merged within 10 minutes and main's CI then fails, the lane merges one at a time until main is green again.
- Paws reads package roots, review apps, suggested findings, who approves rule files, high-risk paths, ignored pull request comments and scheduling exemptions from the repository's [`.agents/paws.yaml`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) on main.
- **Pull request comments**: how long Paws collects pull request comments and changes-requested reviews before it sends them to the agent in one fix round is set per repository, in `merge.comment_quiet_seconds` and `merge.comment_max_wait_seconds` of the repository's `.agents/paws.yaml` ([Closeout policy](closeout-policy.md#configure-a-repository-in-agentspawsyaml)). Without them Paws waits 60 seconds after the latest one and at most 300 seconds after the first.
- Pull request comments and changes-requested reviews wait at most 900 seconds, counted from the head's push, for review apps still checking the head. Past it, Paws restarts with what has arrived. While GitHub's checks can't be read, the wait holds until this long after the feedback arrived.
- **Pull request checks** › **CI fix attempts**, from 1 to 10: `PAWS_DEFAULT_CI_FIX_ATTEMPTS` in the [service environment](#deployment-defaults), default 3. The Merging page shows it read-only. A repository's [`limits.ci_fix_attempts`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) overrides it. Red CI counts as a fix round.
- **When Paws finishes the issue's session**: **When the whole flow is over** (default), **When the pull request opens**, **When CI is green**, or **When CI is green and the pull request has been quiet** for **Quiet for, minutes** (1 to 120, default 10). Paws keeps fixing review comments and CI either way. [When the session finishes](linear-agent-sessions.md#when-the-session-finishes) explains each choice.
- **Changes to rule files** › **Approval before the merge**: with `PAWS_PUBLIC_URL` set to an https address, a pull request that changes a file in an `.agents`, `.paws` or `.rulecheck` folder, at the root or deeper, or a file that `.agents/closeout.yaml` loads from elsewhere, waits for a person's approval on its issue page. A repository can leave these folders to its checks with [`merge.rule_files`](closeout-policy.md#choose-who-approves-rule-files) in its `.agents/paws.yaml` on main, except for the [workflows](issue-flows.md#change-a-flow) in your configuration repository: they always need a person. To ask a person about other files, add the [High-risk files check](closeout-policy.md#high-risk-files).
- **Ignored PR comments**. Paws accepts reviews, comments and replies from active workspace members who can push to the repository and from bots listed in `merge.review_apps`. For each member, Paws uses the account on their [credit link](github-app.md#credit-link) or, if they have no link, the account they signed in with. Unlinking excludes both accounts. GitHub organization membership alone doesn't count. `merge.ignore_comment_bots` and `merge.ignore_comment_markers` in the repository file control which of those are still ignored. Edits and deletions never restart the item. Paws writes a journal line for each one it drops as untrusted.
- **Conflict-prone files**: a file is conflict-prone after **Conflicts before a file holds work** (1 to 20, default 2) merge-queue conflicts within **Counted over the last** days (1 to 30, default 7). While a running or merge-queue item changes one, a queued item that changes it too waits. **Hold work that changes conflict-prone files**, on by default, turns this off for every repository. A file listed in the repository's `merge.parallel_files` never holds work.

Paws merges after verification, required CI, reviews and branch protection permit it. Follow the dashboard's merge queue for the current reason work is waiting.

### Queue and limits

Workspace › Queue and limits. Saves apply to the next scheduling pass.

- **Start timeout** sets how many hours Paws waits before asking whether to keep waiting or stop. Choose 1 to 720 hours. The default is 24. The clock starts when work enters the queue. A known usage reset starts the clock at the reset time. Work waiting for an unfinished dependency has no separate deadline. **Keep waiting** adds another full interval. If the item can start before you answer, Paws closes the question and starts it.
- **Running at once per person or project**: 1 to 1000; empty (default) means no limit. Free runners take turns between the people and projects with queued work.

#### Time limits

**Implementation** (the first turn, a follow-up and an answer to a question) takes minutes, 1 to 10080, or **No time limit**. It defaults to `PAWS_MAX_AWAKE_MS`, 3 hours when that is unset. The limit is fixed when an item is delegated and when a person asks for more time. Fix rounds (CI, review comments, Closeout findings and merge conflicts) and Closeout are not time limited.

Time limits count active work only. Queued items, runner capacity waits, questions, pauses, usage limits, retry backoff, Closeout waiting on CI or a runner, and the merge queue count zero.

When implementation reaches its limit, Paws stops the agent and asks in the Linear session ("Implementation reached its 3 h limit"): Continue or Stop, plus Merge once Closeout accepted a head. Accepted work in the merge queue or re-verification is not stopped. A task without a Linear session pauses when Closeout accepted a head, and fails otherwise. Continue and a reply in the Linear session start the limit over. Paws' own restarts do not reset it.

#### Item limits

`GET /api/settings/item-limits` shows the workspace agent turn limit and item spend limit: the saved values and the effective values. An admin changes them with `PUT /api/settings/item-limits` and a body such as `{ "turns": 20, "spendUsd": 100 }`. Both are whole numbers, turns 0 to 1,000 and dollars 0 to 10,000. Once an item reaches a limit, Paws asks in Linear before its next agent turn. The issue page shows the same decision: the turns and spend used against each limit, and exactly what **Keep going** adds; it raises only the limits the item reached. An omitted value or 0 means no limit of that kind; there is no built-in default. While a limit is on, a repository's `limits.item_turns` or `limits.item_spend_usd` in [paws.yaml](closeout-policy.md) takes precedence over its value; with no workspace limit of that kind, the repository's value does nothing. Admins change both on **Workspace › Item limits** in the dashboard. Only admins can read or change them.

### Agents

Work takes its agents from [paws.yaml](#choose-the-agents-in-pawsyaml), not from a setting. Extra usage is a setting of each account under Settings › Agent accounts. When work moves to another agent, for example after a runner failure, the new agent starts fresh with a short recovery note: why the last attempt stopped, the work-in-progress commit and the latest checks.

### Background helpers

Background helpers choose the kind of work and the repository, and [suggest rules](plugins.md#suggest-closeout-rules) when the plugin is enabled. Under **Workspace › Background helpers**, an admin chooses a provider, one of its models and a monthly token limit. **OpenRouter is the default for first setup.** Install it under **Workspace › Plugins** or choose any other [inference provider](plugins.md) that supports helpers. The page lists every installed provider. One that can't run helpers yet says why, such as a missing key. Each provider, including a local or custom service, requires its own workspace API key saved under **Workspace › Agent accounts**. That key pays for the helpers, also when each member pays for their own work. Member keys, subscriptions, browser logins and keyless connections cannot pay for helpers. These requirements apply only to helpers. Coding agents keep their usual sign-in options.

With a workspace key in place, the setup form preselects OpenRouter. Save a text model with **Enable helpers** checked to start calls. A saved key alone never starts them. If a provider becomes unavailable, Paws keeps your selection and never switches to another provider on its own. Helpers pause when the provider is off or removed, or when its key is missing, refused or used up. The page then says why. Without helpers, new work starts as a code task and Paws asks which repository to use. A provider that refuses the key from a helper marks it as refused for coding work too, and Paws checks it again every 10 minutes.

Helpers need Anthropic or OpenAI from version 0.3.0, or OpenRouter from version 0.2.0. Installing or updating a provider never selects one for you.

The default limit is 10 million tokens per workspace per UTC month. It counts only what helpers use and stops only helpers. Calls already in progress can take usage over the limit. Set a spending limit at the provider too.

Switching the helpers on also lets a workflow file ask another provider that has a workspace key. See [Choose the model of a step](workflows.md#choose-the-model-of-a-step). Those calls count toward the same limit.

### Closeout

Each repository's [Closeout policy](closeout-policy.md) is `.agents/closeout.yaml` on its `origin/main`. Paws has no setting that replaces it.

#### Closeout `retry`

The `retry` block in the repository's Closeout policy sets the fix budgets:

```yaml
retry:
  attempts_per_check: 3
  fix_rounds_per_item: 3
  narrow_after_lines: 800
```

- **`attempts_per_check`**: failed attempts one Closeout check gets, on the agent side and the Paws side. Default 3. A check that reaches it is exhausted and Paws asks the team. `maxFailedAttemptsPerItem` is a legacy alias.
- **`fix_rounds_per_item`**: fix rounds per item, counted since the latest reply from a person in the item's session. Default 3. Closeout findings, red CI and changes-requested reviews all count. When they are spent, Paws asks the team.
- **`narrow_after_lines`**: the size, in changed lines against the base, past which Paws narrows a candidate back to its issue. Default 800; `0` turns the size check off. When Closeout rejects a candidate that is past it, or that doubled since the previous review round and has at least 200 changed lines, the next fix round tells the agent to cut the change back to the issue. Paws narrows once per reply from a person; the narrowing restart counts as a fix round.

Rebase returns are not configurable: three in a row on a known main commit or a conflicting push, and six in any rolling hour, then Paws asks. Only a person's reply in the session refills a budget. [Verification questions](closeout.md#resolve-a-verification-question) describe both.

### Agent instructions

Workspace › Agent instructions.

- **Agent brief** › **Template** replaces the built-in agent brief for every repository; clearing it uses the built-in default.
- Skills come from the repository the agent works in: commit them where that agent looks for them, such as `.claude/skills` for Claude and `.agents/skills` for Codex.
- Hooks come from the repository too. The agent that writes the code runs them, and the reviewer runs none. Claude runs the ones in `.claude/settings.json`. Codex runs the command hooks in `.codex/hooks.json` and under `[hooks]` in `.codex/config.toml`, and Paws takes no other setting from those files. Paws runs Closeout after the turn, whatever a hook answers. A turn that uses a provider's key doesn't start when the repository has settings for that agent, such as `.claude/settings.json` or `.codex/hooks.json`.

### GitHub access

Paws reads repositories through the GitHub API and keeps no local repository mirrors. In every implementation and fix turn the agent can read its repository's pull requests, issues and logs with `gh`; see [What the agent can read on GitHub](runner-enrollment.md#what-the-agent-can-read-on-github). There is no setting for either; a saved `[github_access]` section is dropped at startup.

### VM providers

Each repository lists the providers for its issue VMs in [`vm.providers`](create-vm.md#choose-providers-for-a-repository) of `.agents/paws.yaml`. There is no setting for it, and a saved `[vm_sizes]` section is ignored. Save each provider's API key, and the Tailscale OAuth client or auth key, on the plugin's page under Workspace › Plugins.

### OpenTelemetry

[Install the plugin](plugins.md#install-a-plugin) `@pmdroid/paws-plugin-opentelemetry` first. Without it, Paws sends nothing. **Workspace › Plugins › OpenTelemetry** then sends metrics, alerts, item updates and traces over OTLP, each with its own switch. A saved change takes effect without a restart. Choose a preset for your service and region to fill the address, protocol, header name and temporality, or enter them yourself. Save the API key as **Header value**, or leave it out for a collector without sign-in. Paws never sends a saved header to another server, so remove it before you change the address to one. **Send test** sends one metric with the values in the form, saved or not.

- **Grafana Cloud**: paste the OTLP gateway URL from the OpenTelemetry card of your stack as the address. The header value is `Basic`, a space, and the instance ID and an access policy token as `<instance ID>:<token>` in Base64 ([Grafana Cloud OTLP](https://grafana.com/docs/grafana-cloud/send-data/otlp/send-data-otlp/)).
- **Datadog**: choose the preset of your site; the header value is an API key. Datadog takes only delta metrics ([Datadog OTLP intake](https://docs.datadoghq.com/opentelemetry/setup/otlp_ingest/)).
- **Honeycomb**: choose the US or EU preset; the header value is an API key ([Honeycomb OpenTelemetry](https://docs.honeycomb.io/send-data/opentelemetry/)).
- **New Relic**: choose the US or EU preset; the header value is a license key ([New Relic OTLP](https://docs.newrelic.com/docs/opentelemetry/best-practices/opentelemetry-otlp/)).

### Session search

By default, implementers can search earlier work in the same repository, including work started by other members. Keyword search uses BM25 in Postgres and needs no provider key. Paws removes known credentials and patterns from the passages it indexes. It cannot recognise every secret, such as a password written in ordinary words. The starter or an admin can choose **Hide from search** on the work page to delete the passages immediately. **Restore to search** queues a fresh index.

To turn search off for this repository, set `session_search: false` in `.agents/paws.yaml`. The tools disappear on the next work turn and Paws deletes the index within a day. Paws keeps hidden choices and encrypted transcripts. If the configuration is unreadable, search and indexing pause until the file is valid.

#### Optional semantic search

Keyword search works locally by default. To include passages with similar meaning, a workspace admin can open **Background helpers**, select a provider with a workspace key and a text model, then choose and save a model under **Session search**. This list shows only embedding models the selected provider declares with 1,536 dimensions. OpenRouter offers `openai/text-embedding-3-small` and OpenAI offers `text-embedding-3-small`. A provider can support text helpers alone.

This sends cleaned messages and plans from existing and new searchable sessions and the words in searches to the selected provider. The separate changed-file list stays local. Messages and queries can still mention file names. Review your provider's data policy first. Embeddings share the helpers' monthly token limit. Paws indexes passages in batches, so keyword results are available while the index fills or if the provider is unavailable. Postgres stores vectors with each passage and uses pgvector for cosine similarity when installed.

Turning off helpers pauses semantic search. Saving **Keyword search only** removes stored embeddings. Changing providers clears the old embeddings and requires a fresh selection. If a model disappears, Paws keeps the choice and uses keyword search until you restore the provider and model or choose a replacement. Hiding work or disabling search for a repository removes its embeddings along with the indexed text. These actions cannot recall data already sent.
