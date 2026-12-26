# Configuration reference

Paws has two kinds of configuration:

- [Environment variables](#environment-variables), read once at startup, usually from `PAWS_HOME/https.env`. Change one and restart Paws.
- [Settings](#settings), saved in the database and changed on the Settings pages of the dashboard by a workspace admin. Every Paws process that shares the database reads a save on its next use.

Every repository needs a valid `.agents/paws.yaml` on `origin/main` before Paws starts work. Paws holds new work in that repository until the file is present and valid. This is the smallest valid file.

```yaml
version: 1
```

The [Closeout policy](closeout-policy.md) of each repository, `.agents/closeout.yaml` on `origin/main`, sets the checks and the [fix budgets](#closeout-retry).

### Add verification stages

With the experimental plugin system enabled, you can add installed verification stages to `.agents/paws.yaml`. For example, if your installation provides a stage named `verify-widgets` that accepts a count, use the following configuration.

```yaml
version: 1
pipeline:
  - use: verify-widgets
    with:
      count: 2
```

Paws takes the list from the trusted main branch and saves the stage versions and settings for each attempt. A change on the candidate branch cannot change its own checks. Closeout keeps every existing requirement and runs the added checks in list order. You cannot remove, replace or reorder existing checks here.

An unknown stage or invalid settings hold new work until you correct the file on main. Keep credentials and commands out of `with`. If a stage version changes, start a new attempt. Omit `pipeline` to use the existing checks alone.

## Environment variables

| Variable                                      | What it sets                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Default                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `PAWS_HOME`                                   | The data folder: secrets, PGlite, TLS files and evidence.                                                                                                                                                                                                                                                                                                                                                                                                           | `~/.paws`                              |
| `PAWS_HOST`                                   | The address the dashboard and API listen on.                                                                                                                                                                                                                                                                                                                                                                                                                        | `127.0.0.1`                            |
| `PAWS_PORT`                                   | Their port, a whole number from 0 to 65535; anything else stops startup.                                                                                                                                                                                                                                                                                                                                                                                            | `8787`                                 |
| `PAWS_PUBLIC_URL`                             | The public HTTPS origin people and webhooks reach Paws on, used in setup links, sign-in callbacks and links Paws posts.                                                                                                                                                                                                                                                                                                                                             | None                                   |
| `PAWS_SIGN_IN`                                | How people open Paws: `linear`, or `github` to run without Linear and admit only invited GitHub accounts ([Set up Paws with no issue source](setup-without-an-issue-source.md)). Both need `PAWS_PUBLIC_DASHBOARD=1`. `local` opens a new Paws for one owner on this computer, without sign-in or the public dashboard ([Open Paws on your own computer](workspace-access.md#open-paws-on-your-own-computer)).                                                      | `linear`                               |
| `PAWS_DATABASE_URL`                           | A Postgres server ([Database](postgres.md)).                                                                                                                                                                                                                                                                                                                                                                                                                        | PGlite in `PAWS_HOME/pglite`           |
| `PAWS_ROLE`                                   | What this process starts when several share a database ([role](postgres.md#web-and-worker-processes)): `web` serves the HTTP, webhooks and runners; `worker` runs intake, admission, runs, recovery and delivery, with only a loopback `/health`; `all` does both. A `worker` opens no runner listener and signs runner commands with the key `web` or `all` created, read from the shared database. Any other value stops startup.                                 | `all`                                  |
| `PAWS_STORAGE`                                | `shared` makes Paws check for a Postgres server, `PAWS_SECRET_KEY` and an S3-compatible bucket before it starts, and never falls back to PGlite or a key file in `PAWS_HOME` ([Shared storage](postgres.md#shared-storage)). `local` keeps the key and files in `PAWS_HOME`. Any other value stops startup.                                                                                                                                                         | `local`                                |
| `PAWS_PLUGINS`                                | `off` starts Paws without any installed plugin. Use it when a plugin keeps Paws from starting or slows it down, then remove the plugin. A plugin that fails to load on its own is left out and named in the prerequisite checks under Workspace › Integrations. A plugin that Paws uses but no longer ships is named there too, and its work waits until an admin installs its package under Workspace › Plugins. Any other value than `on` or `off` stops startup. | `on`                                   |
| `PAWS_GITHUB_REPOS`                           | Startup repositories, comma-separated `owner/repo` (`acme/api,acme/web`). An entry that is not `owner/repo` stops startup. Workspaces choose their repositories in Integrations.                                                                                                                                                                                                                                                                                    | None                                   |
| `PAWS_MAX_AWAKE_MS`                           | The Implementation [time limit](#time-limits) in milliseconds when none is saved.                                                                                                                                                                                                                                                                                                                                                                                   | 3 hours                                |
| `PAWS_WEBHOOKS`                               | `1` or `true` turns on the inbound `/webhooks/*` routes and takes Linear events from webhooks; `0` or `false` leaves them off and polls Linear. A GitHub webhook secret alone also turns the routes on, for GitHub events. It wins over the webhook setting saved with the Linear source. Its old name, `LINEAR_WEBHOOKS`, isn't read.                                                                                                                              | Off                                    |
| `LINEAR_TEAM`                                 | Narrows the backstop intake poll to the Linear team with this key. Unset, Paws polls every team it's delegated in.                                                                                                                                                                                                                                                                                                                                                  | None                                   |
| `LINEAR_TEAM_ID`                              | Narrows the backstop intake poll to the Linear team with this ID.                                                                                                                                                                                                                                                                                                                                                                                                   | None                                   |
| `LINEAR_APP_USER_ID`                          | The Linear app user Paws acts as; issues delegated to it are Paws' work. `LINEAR_VIEWER_ID` is read when it is unset.                                                                                                                                                                                                                                                                                                                                               | None                                   |
| `LINEAR_WEBHOOK_SECRET`                       | The Linear webhook signing secret. When set, it wins over the one saved during setup.                                                                                                                                                                                                                                                                                                                                                                               | The secret saved in Settings           |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`    | The Linear app OAuth client ([Workspace access](workspace-access.md)). Set both or neither. Setting just one blocks sign-in. Check `linear-client` under Workspace › Integrations › Prerequisites.                                                                                                                                                                                                                                                                  | The pair saved in Settings, when saved |
| `LINEAR_ORGANIZATION_ID`                      | The only Linear workspace this Paws accepts an installation from.                                                                                                                                                                                                                                                                                                                                                                                                   | Any                                    |
| `LINEAR_ACCESS_TOKEN`, `LINEAR_REFRESH_TOKEN` | A Linear token Paws stores once when the database has none.                                                                                                                                                                                                                                                                                                                                                                                                         | None                                   |
| `GITHUB_APP_ID`                               | The GitHub App ID ([GitHub App](github-app.md)).                                                                                                                                                                                                                                                                                                                                                                                                                    | The App saved in Settings              |
| `GITHUB_APP_INSTALLATION_ID`                  | The App installation. Integrations finds it when unset.                                                                                                                                                                                                                                                                                                                                                                                                             | The App saved in Settings              |
| `GITHUB_APP_PRIVATE_KEY_PATH`                 | Path to the App private key, mode `0600`.                                                                                                                                                                                                                                                                                                                                                                                                                           | The key saved in Settings              |
| `GITHUB_WEBHOOK_SECRET`                       | The GitHub webhook secret.                                                                                                                                                                                                                                                                                                                                                                                                                                          | The secret saved in Settings           |

[Workspace access](workspace-access.md) and [runner enrollment](runner-enrollment.md) describe the variables for a public dashboard and the runner listener.

### `paws install secrets`

Install the control plane from the package ([README](../README.md#install-the-control-plane-from-the-package)).

`bun run paws install secrets` asks for nothing. It prints the public URL from `PAWS_PUBLIC_URL` and the setup link, the same text as `paws setup-link`; before Paws has started once it says to start Paws and run `paws setup-link`. GitHub, Linear and the runner VM keys are then set up in the browser ([workspace access](workspace-access.md)). With `PAWS_SIGN_IN=github` in the env file it leaves Linear out and prints the GitHub sign-in callback URL, `<PAWS_PUBLIC_URL>/auth/github/callback`, to add to the GitHub App ([Set up Paws with no issue source](setup-without-an-issue-source.md)). Secrets already in `PAWS_HOME/secrets` or the environment keep working.

A workspace admin rotates the saved Linear webhook signing secret through the Settings API: `POST /api/settings/linear-client/webhook-secret` with `{"webhookSecret": "…"}`. The next delivery is checked against the new secret, without a restart. While `LINEAR_WEBHOOK_SECRET` is set, the rotation is refused. When the saved secret can't be read, Linear deliveries get 401.

The Linear OAuth client rotates the same way: `POST /api/settings/linear-client` with `{"clientSecret": "…"}`, plus `"clientId"` when the client ID changes. Token refresh, sign-in and reconnection use the new values at once. A new client ID is a different Linear app, so the response says `"reconnectRequired": true` and "Reconnect Linear to finish": Paws pauses Linear access until an admin signs in and reconnects. While `LINEAR_CLIENT_ID` or `LINEAR_CLIENT_SECRET` is set, the rotation is refused. While `LINEAR_APP_USER_ID` or `LINEAR_VIEWER_ID` pins the app user, only the secret can rotate: a new client ID is a new app user.

A public dashboard also needs `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`. Paws checks the pair at startup against the public URL hostname. The runner listener on `PAWS_RUNNER_PORT` uses the same certificate unless `PAWS_RUNNER_TLS_KEY_PATH` and `PAWS_RUNNER_TLS_CERT_PATH` give it its own; `PAWS_RUNNER_HOST` is only its bind address, and `PAWS_RUNNER_URL` sets the origin runners connect to ([A separate runner address and certificate](runner-enrollment.md#a-separate-runner-address-and-certificate)). `PAWS_RUNNER_ENROLLMENT_HOST` and `PAWS_RUNNER_ENROLLMENT_URL` let runners join without reaching the dashboard ([A private enrollment address](runner-enrollment.md#a-private-enrollment-address)). On SIGHUP Paws checks the new pair: a valid pair is served without a restart, and a broken one keeps the current certificate and writes one journal line naming the problem.

`PAWS_PUBLIC_TLS=proxy` is for a public dashboard behind a proxy that terminates HTTPS. Paws then serves plain HTTP, takes no `PAWS_TLS_KEY_PATH` or `PAWS_TLS_CERT_PATH`, runs runner control only with `PAWS_RUNNER_URL`, `PAWS_RUNNER_TLS_KEY_PATH` and `PAWS_RUNNER_TLS_CERT_PATH`, and reads the client address for the sign-in limits from the last `X-Forwarded-For` entry. Any other value fails startup. See [Behind a proxy](workspace-access.md#behind-a-proxy).

## Deployment defaults

Set these variables in the Paws service environment and restart Paws to apply them. On Render, deploy the service after changing an environment variable. While a variable is set, the Settings API refuses a change to the field it sets with HTTP 409 (`Set by <VARIABLE>. Change it in the service environment.`) and accepts the value it shows.

| Variable                          | Default                    |
| --------------------------------- | -------------------------- |
| `PAWS_DEFAULT_IMPLEMENTER_AGENT`  | `claude`                   |
| `PAWS_DEFAULT_IMPLEMENTER_MODEL`  | The agent's default model  |
| `PAWS_DEFAULT_IMPLEMENTER_EFFORT` | The agent's default effort |
| `PAWS_DEFAULT_REVIEWER_AGENT`     | `codex`                    |
| `PAWS_DEFAULT_REVIEWER_MODEL`     | The agent's default model  |
| `PAWS_DEFAULT_REVIEWER_EFFORT`    | The agent's default effort |
| `PAWS_DEFAULT_CI_FIX_ATTEMPTS`    | `3`, from 1 to 10          |

Set `PAWS_DEFAULT_REVIEWER_FALLBACK_AGENT` to enable a fallback. Its optional settings are `PAWS_DEFAULT_REVIEWER_FALLBACK_MODEL` and `PAWS_DEFAULT_REVIEWER_FALLBACK_EFFORT`. Paws ignores the retired `PAWS_DEFAULT_HELPER_*` variables. Set the corresponding `_AGENT` whenever you set a `_MODEL` or `_EFFORT`. The implementer and reviewer must differ in agent or model. The fallback must be Claude or Codex and use a different agent than the reviewer. Paws reports invalid values at startup. [Repository settings](closeout-policy.md#configure-a-repository-in-agentspawsyaml) override deployment defaults. On upgrade, Paws ignores saved reviewer fallback and helper settings, journals their previous agents and models, and removes them from the saved settings. Copy the reviewer fallback you want to keep into the service environment or `.agents/paws.yaml`.

## Settings

Workspace admins change settings under **Workspace** in the dashboard. Invalid saved settings stop startup with what to change. A saved section this Paws does not know, such as one a newer or older build wrote, does not stop startup: Paws ignores it, journals its name, and Workspace › Agents lists it with a **Remove** button that deletes it.

A setting without a control on its page is described by what it does and marked "set through the Settings API": an admin's `PUT` to the page's `/api/settings/…` endpoint saves it.

### Plugin system (experimental)

Experimental plugins are disabled by default. An installation administrator can enable **Workspace → Experimental → Plugin system** and restart Paws to load experimental installations. Repository `.agents/paws.yaml` cannot enable it or load code. The first-party VM providers (exe.dev, Boat, and Hetzner Cloud) are always registered; they still require their own credentials and provider settings. Disabling Experimental Plugins never stops VM cleanup. The [Jira source](jira.md), [GitHub Issues](setup-without-an-issue-source.md#start-work-from-github-issues) and the Linear plugin are not experimental. The first two are offered under Workspace › Integrations, and the Linear plugin loads whenever Linear is connected ([Move Linear to the Linear plugin](linear-agent-sessions.md#move-linear-to-the-linear-plugin)).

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
- Paws reads package roots, review apps, suggested findings, high-risk paths, ignored pull request comments and scheduling exemptions from the repository's [`.agents/paws.yaml`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) on main.
- **Pull request comments**: how long Paws collects pull request comments and changes-requested reviews before it sends them to the agent in one fix round is set per repository, in `merge.comment_quiet_seconds` and `merge.comment_max_wait_seconds` of the repository's `.agents/paws.yaml` ([Closeout policy](closeout-policy.md#configure-a-repository-in-agentspawsyaml)). Without them Paws waits 60 seconds after the latest one and at most 300 seconds after the first.
- Pull request comments and changes-requested reviews wait at most 900 seconds, counted from the head's push, for review apps still checking the head. Past it, Paws restarts with what has arrived. While GitHub's checks can't be read, the wait holds until this long after the feedback arrived.
- **Pull request checks** › **CI fix attempts**, from 1 to 10: `PAWS_DEFAULT_CI_FIX_ATTEMPTS` in the [service environment](#deployment-defaults), default 3. The Merging page shows it read-only. A repository's [`limits.ci_fix_attempts`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) overrides it. Red CI counts as a fix round.
- **When Paws finishes the Linear session**: **When the pull request opens** (default), **When CI is green**, or **When CI is green and the pull request has been quiet** for **Quiet for, minutes** (1 to 120, default 10). Paws keeps fixing review comments and CI either way.
- **High-risk approval**: with the risk gate on, a pull request that changes a high-risk path waits for an approval on its issue page. **Let high-risk changes through when both reviews are clean**, off by default, lets a high-risk head through only if Closeout accepted that exact head under the current policy, `security-review` and `independent-review` passed without P2-or-worse findings, including in pre-existing code, and no rule probe failed. Missing evidence asks a person. Changes to `.paws/high-risk-paths`, a Closeout policy input, `AGENTS.md`, `CLAUDE.md`, `.agents/**` or `.claude/**` always need a person. Automatic approval does not carry to a new or rebased head.
- Paws always classifies changes matching `.agents/**` or `.paws/**` as high-risk. The repository's `merge.high_risk_paths` in `.agents/paws.yaml` on main and its `.paws/high-risk-paths` at the candidate's base commit add to those built-in globs.
- **Ignored PR comments**: a review, comment or review reply reaches the agent only from a GitHub account linked to an active member of the item's workspace who can push to the repository, or from a bot whose app is listed in `merge.review_apps`. GitHub's org membership doesn't count. `merge.ignore_comment_bots` and `merge.ignore_comment_markers` in the repository file control which of those are still ignored. Edits and deletions never restart the item. Paws writes a journal line for each one it drops as untrusted.
- **Conflict-prone files**: a file is conflict-prone after **Conflicts before a file holds work** (1 to 20, default 2) merge-queue conflicts within **Counted over the last** days (1 to 30, default 7). While a running or merge-queue item changes one, a queued item that changes it too waits. **Hold work that changes conflict-prone files**, on by default, turns this off for every repository. A file listed in the repository's `merge.parallel_files` never holds work.

Paws merges after verification, required CI, reviews and branch protection permit it. Follow the dashboard's merge queue for the current reason work is waiting.

### Queue and limits

Workspace › Queue and limits. Saves apply to the next scheduling pass.

- **Start timeout**: how many hours an item may wait to start before Paws fails it, 1 to 720, default 24. Delegating the item again retries.
- **Running at once per person or project**: 1 to 1000; empty (default) means no limit. Free runners take turns between the people and projects with queued work.

#### Time limits

**Implementation** (the first turn, a follow-up and an answer to a question) takes minutes, 1 to 10080, or **No time limit**. It defaults to `PAWS_MAX_AWAKE_MS`, 3 hours when that is unset. The limit is fixed when an item is delegated and when a person asks for more time. Fix rounds (CI, review comments, Closeout findings and merge conflicts) and Closeout are not time limited.

Time limits count active work only. Queued items, runner capacity waits, questions, pauses, usage limits, retry backoff, Closeout waiting on CI or a runner, and the merge queue count zero.

When implementation reaches its limit, Paws stops the agent and asks in the Linear session ("Implementation reached its 3 h limit"): Continue or Stop, plus Merge once Closeout accepted a head. Accepted work in the merge queue or re-verification is not stopped. A task without a Linear session pauses when Closeout accepted a head, and fails otherwise. Continue and a reply in the Linear session start the limit over. Paws' own restarts do not reset it.

#### Item limits

`GET /api/settings/item-limits` shows the workspace agent turn limit and item spend limit: the saved values and the effective values. An admin changes them with `PUT /api/settings/item-limits` and a body such as `{ "turns": 20, "spendUsd": 100 }`. Both are whole numbers, turns 0 to 1,000 and dollars 0 to 10,000. Once an item reaches a limit, Paws asks in Linear before its next agent turn. The issue page shows the same decision: the turns and spend used against each limit, and exactly what **Keep going** adds; it raises only the limits the item reached. An omitted value or 0 means no limit of that kind; there is no built-in default. While a limit is on, a repository's `limits.item_turns` or `limits.item_spend_usd` in [paws.yaml](closeout-policy.md) takes precedence over its value; with no workspace limit of that kind, the repository's value does nothing. Admins change both on **Workspace › Item limits** in the dashboard; members see them read-only.

### Agents

Workspace › Agents. Repositories inherit the [deployment defaults](#deployment-defaults) unless they specify their own profiles.

- **Global defaults** shows the effective implementer and reviewer. They come only from the [service environment](#deployment-defaults), so the Settings API refuses a change to them with HTTP 409. Extra usage is a setting of each account under Settings › Agent accounts.
- **Reviewer fallback** shows the read-only profile from the service environment or **None**.
- **Presets**: each has a **Name** (1–40 letters, digits, spaces, dots, underscores or hyphens; matching ignores case) and its own implementer and reviewer. A routing rule in a repository's [`.agents/paws.yaml`](closeout-policy.md#configure-a-repository-in-agentspawsyaml) names a preset to run matching changes with its implementer. Linear labels don't choose a preset.
- When work moves to another agent, for example after a runner failure or a usage limit, the new agent starts fresh with a short recovery note: why the last attempt stopped, the work-in-progress commit and the latest checks.
- Only workspace admins can read and change these settings.

### Background helper key

Admins can save a separate key for background helpers under **Workspace › Agents › Background helpers**. Choose Anthropic (default model `claude-haiku-5-5`), OpenAI or OpenRouter. Pick a model for OpenAI or OpenRouter. The key stays on the Paws server and never pays for coding or review. Set a monthly token limit and check this month’s use here. Turn helpers off to keep the key, or choose **Remove** to delete it. Changing providers requires a replacement key. Without one, new work defaults to a code task and Paws asks which repository to use.

The default limit is 10 million tokens per workspace per UTC month. Calls already in progress can take usage over the limit. Set a spending limit at the provider too.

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

### Skills

Workspace › Agent instructions.

- **Agent brief** › **Template** replaces the built-in agent brief for every repository; clearing it uses the built-in default.
- **Skills** › **Add a skill** takes an npm package, a git URL (with **Git ref** and **Subfolder**) or **Or upload a folder**, for the **Agents** you check. Paws pins the exact version or commit.
- **Repository skill roots**: a **Repository** and its **Skill root**, an absolute path to an existing folder on the Paws host with [local skills](local-skills.md). Saves apply to the next implementation turn.

### GitHub access

Paws reads repositories through the GitHub API and keeps no local repository mirrors. Every implementation and fix turn gets a read-only GitHub token for its repository; see [the agent's token](runner-enrollment.md#the-agents-read-only-github-token). There is no setting for either; a saved `[github_access]` section is dropped at startup.

### Findings

On the Findings page, an admin sets **Daily grouping time (UTC)**, `06:00` by default; a save moves the next run without a restart. **Group similar findings into suggested fixes once a day** turns grouping off for the workspace; while it is off, the daily job skips the workspace and **Run now** is refused.

Each workspace spends at most one helper turn per UTC day, including **Run now**; failed or interrupted attempts consume it. Unchanged findings skip the helper. Grouping uses the workspace helper key. A member chooses **File as one issue**, **Add to** the suggested issue, or **Dismiss group** with a reason. Filing creates an undelegated Triage issue with the `review finding` label.

### VM providers

`[vm_sizes]` names the providers turned off for new issue VMs (`off_providers`). A `provider` saved there by an older Paws is dropped when Paws starts. Save each provider's API key and the Tailscale auth key on Workspace › Runner VMs.

Paws ignores the `PAWS_MEMBER_VM_*` variables of older versions and names them in its journal at startup (`member_vm_settings_ignored`). You can remove them.

### Telemetry

Settings › Telemetry exports metrics, alerts, item events and traces over OTLP. **Preset** fills the endpoint, protocol, header name and metrics temporality for a vendor and asks only for its credentials; **Custom OTLP** shows every field. The page picks the destination from the saved endpoint's host. Switching to another destination needs its credentials again: the stored header is never sent to a new destination.

- **Grafana Cloud**: paste the OTLP gateway URL and instance ID from the OpenTelemetry card and an access policy token ([Grafana Cloud OTLP](https://grafana.com/docs/grafana-cloud/send-data/otlp/send-data-otlp/)).
- **Datadog**: choose your site and enter an API key; Datadog takes only delta metrics ([Datadog OTLP intake](https://docs.datadoghq.com/opentelemetry/setup/otlp_ingest/)).
- **Honeycomb**: choose US or EU and enter an API key ([Honeycomb OpenTelemetry](https://docs.honeycomb.io/send-data/opentelemetry/)).
- **New Relic**: choose US or EU and enter a license key ([New Relic OTLP](https://docs.newrelic.com/docs/opentelemetry/best-practices/opentelemetry-otlp/)).

## Hoot integration

Paws exposes an opt-in HTTPS API for Hoot, limited to one Linear organization,
team and project. The connection credential can read basic issue status and
start account linking. It cannot file or delegate an issue alone. Each write
also needs a personal grant from a signed-in Paws member with live delegation
access to that team. Hoot verifies the requester and obtains approval for the
write. Paws does not receive Slack IDs or depend on a Paws Slack installation.

Set the following in the Paws web service environment:

- `PAWS_PUBLIC_URL`: the HTTPS origin of this Paws deployment.
- `PAWS_HOOT_ORGANIZATION_ID`, `PAWS_HOOT_TEAM_ID`, `PAWS_HOOT_PROJECT_ID`:
  exact lowercase Linear UUIDs. Use a project suitable for the Hoot channels
  allowed to read its status.
- `PAWS_HOOT_CALLBACK_URL`: the exact HTTPS Hoot callback ending in
  `/auth/paws/callback`. No query string or fragment.
- `PAWS_HOOT_LINEAR_CLIENT_ID`: a dedicated Linear OAuth application's client
  ID. Register the exact Paws callback
  `https://<paws-origin>/api/integrations/hoot/v1/links/linear/callback`.
  The user explicitly authorizes `read,issues:create` as a Linear **user** using
  PKCE. This is separate from the existing Paws sign-in and agent app grants.
  No Linear OAuth secret or user token is configured in Hoot.
- `PAWS_HOOT_TOKEN_SHA256`: a verifier for a fresh random service bearer. Use
  a different bearer for every connection or scope.

Generate the bearer and verifier in a trusted shell. Set `organization`,
`team`, `project`, `callback` and `client_id` to the exact values above
before running this with shell tracing off:

```sh
token=$(openssl rand -hex 32)
printf '%s\0%s\0%s\0%s\0%s\0%s\0%s' \
  paws-hoot-token-v2 "$organization" "$team" "$project" "$callback" "$client_id" "$token" \
  | openssl dgst -sha256 -r
```

Store only the first output field in Paws, and transfer the bearer directly
to Hoot's encrypted connection through your normal secret handling process.
Then unset it. Use the canonical callback URL (the configured origin and
literal path); the verifier hashes seven ASCII fields separated by NUL bytes,
without a trailing separator or newline. Never reuse a bearer for different
scope settings or keep it in logs, history or chat.

Restart Paws and test the connection in Hoot. A user links from Hoot, signs
in to Paws if needed, explicitly consents, and then authorizes the **same**
Linear account on Linear. The Linear user access token is stored encrypted
in Paws; Hoot receives only an opaque revocable grant. The grant
lasts up to 30 days or until revoked. When Linear issues a refresh token,
Paws stores the pair encrypted, refreshes before access expires, coordinates
rotation across processes, and verifies the same Linear user and workspace
again. Without a refresh token the grant ends with the access token. If
Linear revokes authorization, reconnect instead of repeating the write.
Disconnect from Hoot to remove the grant and stored tokens from Paws. To revoke the
underlying authorization in Linear as well, remove the dedicated OAuth app
from the user's Linear authorized applications. Revocation does not cancel
already delegated work.

For service bearer rotation, replace the verifier in Paws, restart every
web instance, then replace the bearer in Hoot and have users relink. To
change the approved scope, disconnect Hoot and remove its old channel grants
and pending approvals. Disable the old Paws configuration and restart all
web instances before setting a new scope and a new bearer. Do not migrate
old approvals to a new destination.

All service calls use `Authorization: Bearer <token>` over HTTPS:

| Method and path                                     | Behavior                                                                                                                                                                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/integrations/hoot/v1/connection`          | Verifies the configured Paws app can see the project in the chosen team. Returns `creates`: `linear_issue`, or `paws_work` when Hoot starts Paws work instead (see below).                                             |
| `POST /api/integrations/hoot/v1/links/start`        | Starts a ten-minute browser authorization with `state` and `code_challenge` (S256).                                                                                                                                    |
| `POST /api/integrations/hoot/v1/links/exchange`     | Trades a single-use `code` and `code_verifier` for `user_grant` and `expires_at` (Unix milliseconds).                                                                                                                  |
| `POST /api/integrations/hoot/v1/links/revoke`       | Revokes the grant in `X-Paws-User-Grant`.                                                                                                                                                                              |
| `GET /api/integrations/hoot/v1/issues/{identifier}` | Returns only the stable `issue_id`, current identifier, workflow status and canonical Linear URL (or null). An out-of-scope issue returns 404.                                                                         |
| `POST /api/integrations/hoot/v1/issues`             | Requires `X-Paws-User-Grant`. Creates the issue using the linked Linear **user** token and requests delegation to the separately verified Paws app. The existing Paws intake, account and runner policies still apply. |

Paws requests assignment to the verified Linear requester and delegation to the
Paws agent in the same create call. Hoot cannot choose a different assignee.

POST issue creation accepts only `request_id` (64 lowercase hex characters),
`title` (1–256 characters) and `description` (1–20,000 characters), within a
64 KiB JSON body. Retry the same approved write with the same ID and
content. A reused ID with different content returns 409. If a response is
lost, do not issue a new request ID. Each web process accepts up to 12 write
requests per minute for this integration. Existing issues can be read but
must still be delegated from Linear itself. Paws verifies Hoot-originated work
and opens the pull request, but never automatically merges it or adds it to
GitHub’s merge queue. A person merges it in GitHub. A status of `delegated` does not
prove a runner started or a Linear agent session was created.

Before rollout, verify in a disposable Linear team that a user-authenticated
create attributes the issue and the delegation to the intended user, creates
an agent session, and reaches Paws intake with the user's normal account
and permission gates. The local tests exercise the protocol with synthetic
Linear responses, not a live workspace.

### Hoot with no Linear connected

Hoot can also start work in Paws itself, with no issue. Paws then starts the
work as the linked Paws member, who owns it, and Hoot gets the work's key
and its page in Paws. Leave every Linear value above unset and set:

- `PAWS_PUBLIC_URL` and `PAWS_HOOT_CALLBACK_URL`, as above.
- `PAWS_HOOT_WORKSPACE_ID`: the Paws workspace Hoot starts work in. Only its
  members can link, and Hoot can read the status only of work it started there.
- `PAWS_HOOT_TOKEN_SHA256`: the verifier of a fresh service bearer, bound to
  that workspace:

```sh
token=$(openssl rand -hex 32)
printf '%s\0%s\0%s\0%s' paws-hoot-token-v3 "$workspace" "$callback" "$token" \
  | openssl dgst -sha256 -r
```

A user links from Hoot, signs in to Paws if needed and allows Hoot to start
work as them. There is no Linear step, and the link carries no Linear token.
Paws checks the member again on every write, and a member who leaves the
workspace can no longer start work through Hoot.

With Linear connected, `PAWS_HOOT_CREATES` chooses what Hoot creates:
`linear_issue`, the default, or `paws_work`. With `paws_work`, the bearer and
the Linear member check stay as above, links skip the Linear authorization,
and Hoot uses the work routes below. The issue routes then answer 409, as the
work routes do while Hoot files Linear issues.

| Method and path                                | Behavior                                                                                                                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/integrations/hoot/v1/work`          | Requires `X-Paws-User-Grant`. Starts the work through Paws's start command and returns `item_id`, `key`, `status` and `url`, the full address of the work's page in Paws. |
| `GET /api/integrations/hoot/v1/work/{item_id}` | Returns the same fields for work Hoot started in this workspace. Other work returns 404.                                                                                  |

The request takes `request_id`, `title` (1–200 characters) and `description`
as for an issue, and an optional `repository` as `owner/repo`, which must be
a repository the workspace connected. Leave it out to choose the repository
later. The same request ID from the same member returns the same work, and a
reused ID with different content returns 409. Paws never merges work Hoot
started on its own: a person merges it.

Hoot receives the work's events through [workspace webhooks](workspace-webhooks.md).
Work with no issue names `item_id` and no issue fields, so match events by
`item_id`.
