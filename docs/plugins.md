# Plugins

A plugin adds GitHub, a tracker, a coding agent, an inference provider, a cloud VM provider, an export or a check to Paws. A new Paws has none, and an admin [installs them](#install-our-plugins). Paws needs at least one coding agent before it can work, and GitHub before it can change code and open pull requests.

A plugin runs inside Paws and can do anything Paws can, including reading its secrets. For a package from npm, Paws checks that a download matches npm's checksum, but not what the code does. For a file, it can't check who made it either. Only install plugins you trust.

## Install a plugin

You need to be an admin, and this Paws must have exactly one workspace.

1. Open **Workspace › Plugins**.
2. Under **Install a plugin**, enter the package name and an exact version, then select **Check package**.
3. Read what the plugin is and what it needs, then select **Install plugin**.
4. If the plugin shows **Starts after a restart**, select **Restart Paws** at the top of the page. You can install more plugins first and [restart once](#restart-paws). Any other plugin runs at once.

### Which plugins need a restart

Coding agents, inference providers, agent tools, event plugins, secrets plugins, connected apps such as Hoot, exports and checks start and stop while Paws runs. A plugin that you remove finishes the work it is doing first.

GitHub, trackers, networks and VM providers need a restart after you install, update or remove them. Paws sets up their sign-in pages, webhook addresses and running VMs once, when it starts.

Restart the web service after changing its environment. Installing or updating the Hoot package alone keeps existing links, approvals and webhook subscriptions. The [Hoot guide](../packages/plugin-hoot/README.md) covers upgrades and rollback.

### Choose the provider of an agent

A coding agent needs an inference provider, the service that runs its models. When you install Claude, Codex or OpenCode, Paws asks which provider it should use. The usual one is chosen for you: Anthropic for Claude, OpenAI for Codex and OpenCode Console for OpenCode. The list has the other providers that work with the agent. Paws installs the one you choose together with the agent, and the agent uses it wherever [`paws.yaml`](configuration.md#choose-the-agents-in-pawsyaml) names no provider. You can change it later on the agent's page.

The provider also decides how people sign in:

| Provider         | Plan                                   | API key |
| ---------------- | -------------------------------------- | ------- |
| Anthropic        | Claude plan, for Claude                | Yes     |
| OpenAI           | ChatGPT plan, for Codex                | Yes     |
| OpenRouter       | No                                     | Yes     |
| OpenCode Console | OpenCode Console account, for OpenCode | No      |
| Google AI plan   | Google AI plan, for OpenCode           | No      |

Each person [signs in](runner-enrollment.md#sign-in-to-agent-accounts) under **Settings › Agent accounts**. An admin can switch each provider on or off for the workspace under **Workspace › Plugins**.

### Plugins that Paws installs itself

When a `paws.yaml` names one of our own agents or providers that isn't installed, Paws installs it, and an agent's usual provider with it. The work then waits until someone signs in. Paws does this only for [our own plugins](#install-our-plugins). A plugin from anyone else needs an admin. If you remove an agent that a `paws.yaml` still names, Paws installs it again when work needs it, so take it out of the file first.

A repository also gets [language plugins](#language-plugins) for its detected projects. On a new installation, Paws can add the [public model catalog](#model-lists-and-prices) when an agent or provider needs it.

### Set up the plugin

A tracker then gets its page under **Workspace › Plugins**, where you connect it. After an admin connects Linear, each member [links their own account](workspace-access.md#link-your-linear-account) before delegating work. GitHub Issues needs [GitHub](github-app.md), and on its page you [turn it on for each repository](setup-without-an-issue-source.md#start-work-from-github-issues). Work uses a coding agent once a [`paws.yaml` names it](configuration.md#choose-the-agents-in-pawsyaml). If an agent has settings of its own, set them on its page under **Workspace › Plugins**. That page shows the plugin's defaults and the workspace's values. A setting that a repository can set for itself in `.agents/paws.yaml` says so, but the page doesn't show the repository's value. Work in a repository waits if that file names a plugin that isn't installed, or sets something that the plugin doesn't let a repository set. Remove the entry then. exe.dev, Boat and Hetzner get their pages under **Workspace › Plugins**. There you save the [exe.dev token](create-vm.md#give-paws-an-exedev-token) or the [Boat key](create-vm.md#boat), or [set up Hetzner](create-vm.md#hetzner-cloud-issue-vms). Work can use them from then on. A cloud VM provider from someone else works the same way: once an admin saves its key, Paws can create VMs there for work. A cost or monitoring export runs on its own. If you install more than one of a kind, the last one installed runs. Set up the cost export on the **Costs** page, and [OpenTelemetry](configuration.md#opentelemetry) on its page under **Workspace › Plugins**.

During a turn, the agent reads pull requests, issues and logs with `gh` through the plugin of your code host. If you use a code host whose plugin doesn't offer this, the agent works without `gh` and its instructions say so.

A check verifies finished work. It runs once a repository names it in its [Closeout policy](closeout-policy.md#use-a-check-from-a-plugin). An admin can turn off a check that is an extension on its page under **Workspace › Plugins**. It then stays off after a restart, and work in a repository that names it waits with that reason until it is on again or the repository no longer names it. For now, Paws can't install a check that runs commands, reads CI results or starts a reviewer. The Plugins page says so when you select **Check package**.

Claude, Codex and OpenCode only come from our own packages, `@pmdroid/paws-plugin-claude`, `-codex` and `-opencode`. The package gives Paws the agent's models and usage, and names the program that each new issue VM installs. When Paws names agents under **Needs its own package**, one button installs the packages of all the agents you have accounts for. Another plugin can still choose a similar label, so check the package name before you install it.

A plugin that needs others shows **Works with** at the top of its page, and its page opens right after you install it. Each line has the one step that is left, such as **Install**, **Turn on**, **Add** or **Test**. **Add** fills in the entry on the other plugin's page, and you check and save it there. Skip a line that you don't need. You can bring it back later. Only admins see the list.

## Find a plugin and its settings

**Workspace › Plugins** lists every installed plugin with its version, state and health, grouped by the job it does: trackers and code, agents and models, checks, machines, tools and secrets, and reports. Select a name to open the plugin's page. The settings search also finds a plugin by the name of a setting or by its help text.

A plugin's page shows its state and health, its buttons, its links and addresses, its secrets, its settings, its log and a way to remove it. A plugin that is off or can't start keeps its page. The page says why it doesn't run, and you can still change its settings. Hetzner is an exception: it stores its settings itself, so they only show while it runs. Only admins can open these pages. What a member sets for themselves is under **Settings › Connections**.

Not every plugin has all of these parts:

- **Buttons** work with what is on the page, also before you save it, and don't save it. The answer shows next to them.
- **Links and addresses** has the webhook and callback address that you enter at the other service.
- **Secrets** are never shown again after you save them. A file is read in your browser, and Paws saves its text.
- **Fill in for …** fills the settings with a preset. Check them, then select **Save settings**.
- **Repositories** has the values of each repository. Select **Edit** to change one. Where the workspace has a default, an empty value uses it. A row can also say what is still to do. **Check again** then checks that repository once more.

If someone else saved while you were editing, Paws doesn't overwrite their change. Select **Reload** to see it, then make yours again. Paws can't show every setting in a form. The page names such a setting, and the plugin's buttons and secrets still work.

What you set only for yourself, such as your own account at a service, is under **Settings › Connections**. Everyone sees only their own part there. **Use workspace default** goes back to what an admin chose.

### Choose the plugins of a repository

List the plugins that a repository uses in `.agents/paws.yaml` on the default branch, by their plain names. An entry with a slash picks one part of a plugin, such as one MCP server.

```yaml
version: 1
plugins: [findings, rule-suggestions, mcp/sentry]
```

An empty list turns plugins off for the repository. Without a list, Paws uses the plugins whose settings turn on `default_for_repositories`. What a repository sets for a plugin stands under `plugin_settings`:

```yaml
plugin_settings:
  vm-provider:harbor:
    region: eu
```

A setting that the plugin doesn't have, or doesn't let repositories change, holds new work in the repository until `main` is fixed. This is also the case before an admin has set the plugin up.

If a listed plugin has tools or skills for agents and none of them reach a turn, the work says why, for example "Skipped findings: not enabled."

### Allow a plugin to change things

Some plugins give the coding agent tools that change something outside the repository, for example a tool that files an issue. The install check marks these tools with "(changes things)". They stay off until an admin opens the plugin under **Workspace › Plugins** and turns on **Allow changes**.

The agent gets such a tool only when all of this is true:

- the plugin is on and an admin turned on **Allow changes**
- the repository names the plugin itself in `plugins` in `.agents/paws.yaml`. Being used by default isn't enough
- the agent builds the change. Reviewers never get these tools

Paws checks this again on every call, so turning the switch off also stops work that is already running. If you remove the plugin and install it again, the switch is off.

When the agent makes the same call twice in one piece of work, Paws runs it once and gives the first answer again. If a call broke off, the agent is told that the result is uncertain, and Paws doesn't repeat it. The log shows the plugin, the tool, the work and the result, never what the agent sent.

### When a plugin misses an event

A plugin can react when a review is accepted or when the checks on the default branch change. If that fails, Paws tries again after 30 seconds, 2 minutes, 10 minutes and 1 hour. The plugin's page shows the **Last failure** with its reason. An event that is a week old, or whose plugin was turned off or removed, is dropped. When Paws can't read `.agents/paws.yaml` at the moment of the event, it doesn't know which plugins the repository chose, so it sends the event to none.

## Install our plugins

These plugins have their own packages:

| Plugin                    | Folder                                | Package                                    |
| ------------------------- | ------------------------------------- | ------------------------------------------ |
| GitHub                    | `packages/plugin-github`              | `@pmdroid/paws-plugin-github`              |
| Claude                    | `packages/plugin-claude`              | `@pmdroid/paws-plugin-claude`              |
| Codex                     | `packages/plugin-codex`               | `@pmdroid/paws-plugin-codex`               |
| OpenCode                  | `packages/plugin-opencode`            | `@pmdroid/paws-plugin-opencode`            |
| exe.dev                   | `packages/plugin-exe-dev`             | `@pmdroid/paws-plugin-exe-dev`             |
| Boat                      | `packages/plugin-boat`                | `@pmdroid/paws-plugin-boat`                |
| Hetzner                   | `packages/plugin-hetzner`             | `@pmdroid/paws-plugin-hetzner`             |
| Linear                    | `packages/plugin-linear`              | `@pmdroid/paws-plugin-linear`              |
| Jira                      | `packages/plugin-jira`                | `@pmdroid/paws-plugin-jira`                |
| GitHub Issues             | `packages/plugin-github-issues`       | `@pmdroid/paws-plugin-github-issues`       |
| models.dev                | `packages/plugin-models-dev`          | `@pmdroid/paws-plugin-models-dev`          |
| Anthropic                 | `packages/plugin-anthropic`           | `@pmdroid/paws-plugin-anthropic`           |
| OpenAI                    | `packages/plugin-openai`              | `@pmdroid/paws-plugin-openai`              |
| OpenRouter                | `packages/plugin-openrouter`          | `@pmdroid/paws-plugin-openrouter`          |
| OpenCode Console          | `packages/plugin-opencode-console`    | `@pmdroid/paws-plugin-opencode-console`    |
| Google AI plan            | `packages/plugin-google-ai-plan`      | `@pmdroid/paws-plugin-google-ai-plan`      |
| 1Password                 | `packages/plugin-1password`           | `@pmdroid/paws-plugin-1password`           |
| MCP servers               | `packages/plugin-mcp`                 | `@pmdroid/paws-plugin-mcp`                 |
| MCP access                | `packages/plugin-mcp-access`          | `@pmdroid/paws-plugin-mcp-access`          |
| Rule suggestions          | `packages/plugin-rule-suggestions`    | `@pmdroid/paws-plugin-rule-suggestions`    |
| Default branch CI         | `packages/plugin-ci-main`             | `@pmdroid/paws-plugin-ci-main`             |
| JavaScript and TypeScript | `packages/plugin-language-javascript` | `@pmdroid/paws-plugin-language-javascript` |
| Python                    | `packages/plugin-language-python`     | `@pmdroid/paws-plugin-language-python`     |
| Go                        | `packages/plugin-language-go`         | `@pmdroid/paws-plugin-language-go`         |
| Rust                      | `packages/plugin-language-rust`       | `@pmdroid/paws-plugin-language-rust`       |
| Ruby                      | `packages/plugin-language-ruby`       | `@pmdroid/paws-plugin-language-ruby`       |
| Findings                  | `packages/plugin-findings`            | `@pmdroid/paws-plugin-findings`            |
| Workflows                 | `packages/plugin-workflows`           | `@pmdroid/paws-plugin-workflows`           |
| Issue match               | `packages/plugin-issue-match`         | `@pmdroid/paws-plugin-issue-match`         |
| Pylon                     | `packages/plugin-pylon`               | `@pmdroid/paws-plugin-pylon`               |
| Sentry                    | `packages/plugin-sentry`              | `@pmdroid/paws-plugin-sentry`              |
| Hoot                      | `packages/plugin-hoot`                | `@pmdroid/paws-plugin-hoot`                |
| Budget alerts for chat    | `packages/plugin-alert-chat`          | `@pmdroid/paws-plugin-alert-chat`          |
| Budget alerts by email    | `packages/plugin-alert-email`         | `@pmdroid/paws-plugin-alert-email`         |
| Cost export               | `packages/plugin-cost-export`         | `@pmdroid/paws-plugin-cost-export`         |
| OpenTelemetry             | `packages/plugin-opentelemetry`       | `@pmdroid/paws-plugin-opentelemetry`       |

The ones that this Paws doesn't have yet are listed under **Available** in **Workspace › Plugins**. Select **Install** next to each plugin that you want, and [restart Paws](#restart-paws) once if the page asks for it. The page says where a plugin comes from:

- **A version alone:** the package comes from npm, and its checksum has to match the one that this Paws knows.
- **Built from this Paws' source** means the plugin comes from the same revision as Paws. The Linux executable carries prebuilt packages for plugins without pinned npm releases. Install them offline under **Available**. A source checkout builds the plugin on demand. [Update it](#update-a-plugin) after upgrading Paws.
- **Install it from a file** appears when neither a compatible release nor a local package is available. [Build the file](#build-our-plugins-as-files) on a computer with a clone.

### Language plugins

When Paws refreshes the repository list or prepares work, it checks file names on the default branch or the saved base of a local task. It ignores dependency, fixture, generated and hidden directories. A candidate branch can change which tests run. It cannot choose a package, a version or a download address.

On a single-workspace installation Paws automatically installs one approved package for each matching language. A repository with `web/package.json` and two services with `pyproject.toml` gets two packages. The runner checks all three roots. Paws reuses installed packages when other repositories need them. Removing a project from the trusted branch stops its suggestions after the next scan and leaves the package installed.

| Plugin                    | Example evidence                   | Test selection                      |
| ------------------------- | ---------------------------------- | ----------------------------------- |
| JavaScript and TypeScript | `package.json`, `bun.lock`, `*.ts` | Bun, Vitest and Jest                |
| Python                    | `pyproject.toml`, `*.py`           | pytest                              |
| Go                        | `go.mod`, `*.go`                   | Go packages                         |
| Rust                      | `Cargo.toml`, `*.rs`               | Cargo and nextest                   |
| Ruby                      | `Gemfile`, `*.rb`                  | Runs the configured command in full |

Look under **Workspace › Plugins** for detected file types, project counts and installation status. Disable or remove a package to opt out. Enable or reinstall it to resume. `PAWS_PLUGINS=off` stops automatic installation. Installation alone never provisions a runtime or edits the repository. The runner combines missing tools into a single suggestion for approval.

Paws can use the packages in its Linux executable offline. If installation fails, Paws waits five minutes before trying again on a scan. A repository with an unreadable tree or an unavailable plugin keeps its required checks. A compatible runner uses the full configured suite when it cannot safely narrow the tests. Missing executables, invalid policy and required reports still block a pass.

Use the runners and language packages built with the same Paws release.

### Model lists and prices

On a Paws with one workspace, the first agent or provider that needs the public catalog adds **models.dev** from Paws’ own packages. It needs the OpenAI and Anthropic plugins from version 0.3.0. The catalog uses no account key. OpenRouter reads its own list separately.

Paws checks prices and provider lists at startup and every six hours. It retries a missing first list after five minutes. Before a runner reports its models, Paws supplements the bundled choices once a day. A runner’s list takes precedence. A public download serves every workspace. Turning the catalog off in all workspaces or removing it stops downloads. Enable or reinstall it to resume updates.

If the catalog is unavailable, saved provider lists and prices remain available. A model removed from a provider’s list keeps its price for old work. A reported cost takes precedence over an estimate. Estimates use the exact provider and model. A missing price stays unknown, and a free model counts as zero.

### Build our plugins as files

Build the files from the source of the Paws version that you run. In the last command, name the plugins you want:

```sh
git clone --branch v<version> https://github.com/pmdroid/paws-app
cd paws-app
bun install --frozen-lockfile
bun run paws plugin pack packages/plugin-claude packages/plugin-jira
```

The build puts the libraries of a plugin into its file. They are listed under `devDependencies` in `package.json`, so an install with `--production` can't build plugins.

Each file is in the `dist` folder of its plugin. Sign in to Paws, [install each file](#install-a-plugin-from-a-file) under **Workspace › Plugins** and restart Paws once if the page asks for it.

If Paws runs from this repository, stop it and install the folders directly instead:

```sh
bun run paws plugin install packages/plugin-claude packages/plugin-jira
```

While a package that this Paws uses is missing, Doctor names it. Work for a missing coding agent waits until its package is back. Connections, settings and links stay stored, and running work goes on. Status updates wait, and Paws sends them after you install the package and restart. Nothing has to be connected again.

Without the GitHub package, Paws can't read or change repositories and doesn't take GitHub's webhooks. Work in a GitHub repository can't go on, so finish running work before you change this package. People still sign in with GitHub, and the App and the chosen repositories stay stored. After you install the package and restart, nothing has to be connected again.

This release uses version 2 of the code host webhook format. Install GitHub 0.3.0 from this release and restart Paws. If **Workspace › Plugins** says that Paws can’t use this version of GitHub, update the plugin from the same release as Paws. Keep your existing App, webhook address and secret. Redeliver any failed requests from the GitHub App’s **Advanced** page. Paws remembers which deliveries it accepted before the restart.

Without the exe.dev, Boat or Hetzner package, Paws makes, wakes and deletes no VM there. Doctor and the log at the start name each of these VMs that still exists, a VM that is on keeps costing money, and an unfinished one still counts toward its member's VM limit. Paws keeps its record of each one, with your key, the sizes and the times, and goes on with them after you install the package and restart. A VM in which Paws was just preparing a Boat snapshot isn't named. Boat ends it after an hour, and Paws deletes it once the package is back. The cost record of a Hetzner server stays open and counts toward the month until Paws has deleted the server.

What happens in the tracker meanwhile depends on the tracker:

- **Linear:** Paws catches up on issues that people delegated or changed. It doesn't add its own messages from that time to the Linear session later; they are in Paws. GitHub sign-in keeps working while Linear is unavailable.
- **Jira:** Paws catches up on the last 7 days. Set older start labels again.
- **GitHub Issues:** Paws can't catch up. If someone sets the start label or closes an issue while the package is missing, set the label again or close the work in Paws.
- **Hoot:** its calls fail until the package runs.

### Send budget alerts to chat or email

Under **Workspace › Plugins**, install **Budget alerts for chat**, **Budget alerts by email** or both. Open **Costs › Settings › Budget alerts** as a workspace admin.

- For Slack, Discord or Microsoft Teams, choose a service and enter its incoming webhook address. Changing the service requires a new address.
- For email, enter the mail server, port, user, password, sender and up to 20 recipients. Use port 465 for direct TLS or a port that offers STARTTLS. Changing the server, port or user requires the password again.

Save each destination and use **Send test**. Turn on the destinations that should receive monthly warnings and save them. Warnings also appear on **Alerts**.

When upgrading, install the packages for your existing destinations. Paws keeps addresses, passwords, delivery history and pending messages. If a package is missing, that destination waits for the package. Other deliveries continue. To stop pending messages, turn off that destination in **Costs**. Removing the destination also deletes its saved credentials.

## Update a plugin

Paws never updates a plugin by itself. Open **Update or remove** under **Workspace › Plugins**, select **Update** next to the plugin, enter the new version and, if the page asks for it, [restart Paws](#restart-paws). For a plugin that was built from the source of this Paws, **Update** builds it again without asking for a version. A build with the same version replaces the one before it, and Paws can't go back to that one. The old version stays until the new one has started. If the new one fails, the old one runs and the page shows the reason. A check that is an extension is different: no old version runs in its place, because an admin approved the new one. Work that needs the check waits and names the reason until an admin installs a version that starts. If the new version can't use the saved settings, work goes on without an extension, and new work for an agent waits and says so until an admin finishes the settings.

An update of an agent changes the program on VMs that Paws makes from then on. A VM that exists keeps the program it was made with, also for the next turns of its issue.

If the new version keeps its data in another shape, the update says so. Paws converts the rows before the new version starts. If one can't be converted, the new version doesn't start, all rows stay as they were and the plugin's page shows the reason.

### Move older checks to their new kind

Accessibility, Screenshots, Page speed and Security scan are [extensions](#write-a-check) from version 0.2.0 on, a new kind of plugin. **Update** refuses that version, because the move also changes the ID that the saved settings and switches use. Paws makes the move once for each, from the command line, while it is stopped. You need this only for one that is installed in an older version.

1. Back up the database. With the database that Paws keeps itself, stop Paws and copy `~/.paws/pglite`. With your own Postgres, use `pg_dump`.
2. Stop Paws. With your own Postgres, stop every Paws process that uses the database.
3. Install the new Paws version, but don't start it.
4. Run `bun run paws plugin install packages/plugin-accessibility` in the clone of Paws, or `paws plugin install <file>` with the plugin's `.tgz` file. The other folders are `packages/plugin-screenshots`, `packages/plugin-page-speed` and `packages/plugin-security-scan`. Run the command as the user that Paws runs as, with the same `PAWS_HOME` or `PAWS_DATABASE_URL`.
5. Start Paws and open **Workspace › Plugins**. The new version is in the list and shows no problem.

The move keeps everything saved for the plugin, also where it is turned off. A Closeout rule keeps using the check's name, such as `accessibility`, so your `.agents/closeout.yaml` stays the same. Open work keeps its rule and runs the check again with the new version.

The move happens completely or not at all. If the command says that the old version stays installed, nothing in the plugin's data was changed. The command also prepares the database for the new Paws version, even when it refuses the move, so an older Paws can't start with it afterwards. If you run it again after it worked, it changes nothing. The command refuses while a Paws process still uses the database. After a crash, wait a minute and run it again.

Paws can't install the old version over the new one. To go back, stop Paws, restore the backup and start the Paws version from before. What Paws saved since the backup is lost.

## Install a plugin from a file

Use a file to try a plugin that you are building, without publishing it.

1. Run `paws plugin pack <folder>` with the plugin's source folder. It builds the plugin and writes one `.tgz` file to the `dist` folder.
2. Open **Workspace › Plugins** and choose that file under **Install a plugin**.
3. Read what the plugin is and what it needs, then select **Install plugin**.
4. [Restart Paws](#restart-paws) if the page asks for it.

On the computer that runs Paws, `paws plugin install <folder>` does steps 1 to 3. It also takes the file. Run it as the user that Paws runs as, with the same `PAWS_HOME` or `PAWS_DATABASE_URL`. If Paws keeps its database itself, stop Paws first. With your own Postgres, Paws can keep running.

The page shows that the plugin was installed from a file, because the package name in a file can be anyone's. It also shows the start of the build's SHA-256, so you can tell two builds of one version apart. A new build doesn't need a new version: it replaces the one with the same version, and Paws can't go back to that one. Enter the package name and version to replace a file with the version on npm.

Raise the version of a check for each new build, because Closeout keeps a check's result until the version changes. A new build of an agent can keep its version, and so can a check that is an [extension](#write-a-check): Closeout keeps its result for one build only.

## Remove a plugin

Select **Remove** on the plugin's page, or under **Update or remove** on the Plugins page. If the page asks for it, [restart Paws](#restart-paws) then. Paws refuses while the plugin is in use: disconnect a tracker, remove an agent's accounts, or wait until a provider's VMs are deleted. A check stays while open work needs it, so finish or cancel that work first. An export can always be removed. Nothing is exported until one is installed again, and its settings stay stored. To turn the cost export off for good, do that on its page before you remove it. GitHub can be removed too: its connection stays stored, and work on your repositories waits until you install it again. A tracker or an agent that isn't running can be removed too. Its connection or accounts stay stored for when you install it again. To drop a tracker's connection as well, install the tracker, disconnect it and then remove it.

A plugin's own rows stay in Paws when you remove it. Installing the same package again shows them. To delete them, tick **Also delete its data** when you remove the plugin. That can't be undone.

Settings and secrets belong to the plugin's ID, not to its package. A plugin from another package with the same ID takes them over. If you don't want that, clear them on the plugin's page before you remove it.

## Restart Paws

An admin can select **Restart Paws** under **Workspace › Plugins**, and on the page of a plugin whose settings need a restart. Paws is away for a few seconds, and the page comes back on its own. Running work goes on after the restart.

The button works however you started Paws, in a terminal or as a service, and Ctrl+C or the service still stops it. If several Paws processes share one database, all of them restart. It starts the same program with the same environment variables. After you change a variable or install another version of Paws, stop Paws and start it yourself. The button isn't there when this Paws has more than one workspace.

If Paws doesn't come back within a minute, the page says so. The reason is in the terminal or the service log where Paws runs.

## When a plugin keeps Paws from starting

Start Paws with [`PAWS_PLUGINS=off`](configuration.md#environment-variables). No installed plugin runs then, GitHub included, and Doctor says so. Work on your repositories waits. Remove the plugin on the Plugins page and start Paws normally again.

## When a plugin keeps Paws from working

Plugins run inside the Paws program, so an endless loop in one of them stops everything else. Paws notices this by itself:

- If Paws stands still for 30 seconds in one call of a plugin, or while a plugin loads, it starts again without that plugin. Running work goes on as after any restart. The plugin's page says **Turned off by Paws**, with the call and the time. An admin can install a fixed version or select **Turn on again** there. Paws turns it off again if it still loops.
- If Paws stands still for 60 seconds and can't tell why, it starts again and turns nothing off. This happens when the loop comes after an `await`, or in a timer. If the same plugin was the only one with unfinished work in the last three such stops within a day, Paws turns it off. Until then Doctor names the plugins that had unfinished work.
- After the second stop in a day that turned nothing off, Paws waits twice as long each time, up to an hour.
- Paws never turns off the plugin of your code host, because you may need it to sign in. It starts again, and Doctor names the plugin.

Time in which the computer sleeps doesn't count. If Paws can't start itself again, it ends, and a service or container starts it. If you run it in a terminal, start it yourself. Paws doesn't watch for this under a debugger (`--inspect`) or with `PAWS_PLUGINS=off`.

## Build a plugin

1. Create a folder with your source and a `package.json` that names it:

   ```json
   {
     "name": "@acme/paws-tracker",
     "version": "1.0.0",
     "paws": { "label": "Acme Tracker", "entry": "src/index.ts" }
   }
   ```

   The entry file's default export is a function that returns the plugin.

2. Run `paws plugin build <folder>`. It writes one file of at most 10 MB, its manifest and the licenses of the libraries in it to the `dist` folder. A library without a license stops the build.
3. Run `paws plugin check <folder>` to check the result the way Paws does, and [install it from a file](#install-a-plugin-from-a-file) to try it.
4. Publish the `dist` folder to npm with `npm publish ./dist --access public`. Paws installs public packages only.

### Add first-party language support

Follow `packages/plugin-language-python` for a selector or `packages/plugin-language-ruby` for full checks. Export one `LanguageDescriptor` from the package, with API version 1, its package ID and version, file names, source extensions and selector capabilities. The metadata-only plugin and the trusted runner import that descriptor. Register the package in the Paws catalog and the runner build. Each marker and selector ID must have one owner. Changing the descriptor requires a matching Paws and runner release.

Implement `tools` for project-local suggestions and `selectors` for command validation, planning and reports. Only the runner shipped with Paws receives the runner services. A job carries approved IDs, versions and relative roots. Paws owns deadlines, test execution, approval and the decision to accept a check.

### Write the settings

Your plugin declares everything a person sees of it: its label, settings, choices, secrets, buttons, presets, links and help texts. Paws only draws them, keeps the values and checks who may change them. Paws itself holds no setting, text or special case for a single plugin, so nothing in `src/dashboard` or `src/settings` may name one. `bun run plugin-names` checks that. `ALLOWED` in `scripts/check-plugin-names.ts` lists the few exceptions, such as signing in with GitHub, each with its reason.

Add `@pmdroid/paws-plugin` and `zod` to your package and describe the settings with Zod. Paws draws the page and checks what an admin saves from that description:

```ts
import { z } from "zod";
import { definePlugin, PLUGIN_API_VERSION, pluginSettings } from "@pmdroid/paws-plugin";

const values = z.strictObject({
  startLabel: z.string().min(1).max(50).default("paws").meta({
    title: "Start label",
    description: "Work starts when an issue gets this label.",
    repoOverride: true,
  }),
  onDone: z
    .union([
      z.literal("close").meta({ title: "Close the issue" }),
      z.literal("comment").meta({ title: "Only comment" }),
    ])
    .default("close")
    .meta({ title: "When work is done" }),
});
const secrets = z.strictObject({
  apiKey: z.string().meta({ title: "API key", credentialKind: "acme-key" }),
});

export const definition = definePlugin({
  kind: "issue-provider",
  name: "acme",
  apiVersion: PLUGIN_API_VERSION,
  implementationVersion: "1.0.0",
  needs: [],
  settings: pluginSettings({ schemaVersion: 1, scope: "workspace", values, secrets }),
});
export type Settings = z.output<typeof values>;
```

- Every setting, choice and secret needs a `title`. A `description` is shown as help.
- `scope` is `installation` or `workspace`. A single setting can have its own `scope` in `.meta()`, also `member` or `repository`: each person or each repository then has a value of its own. With `workspaceDefault: true` an admin sets a value that counts for everyone without one. `repoOverride: true` lets a repository set a workspace setting in `.agents/paws.yaml`.
- `.default()` counts for a setting itself. Inside a list or a group, your plugin gets only what was saved.
- For a list without doubles, add `uniqueItems: true` to its `.meta()`.
- A secret is a plain `z.string()`. Paws saves it under its name and `credentialKind`, so keep both when you update the plugin. For a key with several lines add `input: "text"` to its `.meta()`, for a file `input: "file"`.
- In an agent tool, a secret can belong to each entry of a list: name the list with `per: "servers"`. Each entry is a `z.strictObject()` with a string `id`, and its secret is saved under that `id`. Paws then calls your plugin for one entry at a time: `context.settings()` is that entry, and `context.secret()` gives its secret. An entry with a saved secret can't be removed or get another `url` until the secret is removed.
- A secret that goes to an address in your settings names that setting with `address: "endpoint"`. While the secret is saved, an admin can't change that setting to another server, neither to save it nor to press a button with it. They remove the secret first.
- A check uses `configSchema: optionsSchema(z.strictObject({ … }))` instead, for the options that it gets from the Closeout policy.

`paws plugin build` writes the settings into the package's manifest, so the page also shows them while the plugin doesn't run. Build the plugin again after you change them.

Paws can't use the parts of Zod that run code or change a value, such as `.refine()`, `.transform()`, `.trim()`, `.catch()` and `z.coerce`, nor formats like `z.url()`. `paws plugin build` and `paws plugin check` stop at one and name the setting. Use `.regex()`, or check the value in your plugin.

### Write a check

A check is an extension: a plugin of the kind `extension` with one function that looks at finished work. This one sends work back when a page has no title:

```ts
import { z } from "zod";
import { definePlugin, optionsSchema, type CheckExtension } from "@pmdroid/paws-plugin";

const options = z.strictObject({
  pages: z.array(z.string()).min(1).meta({ title: "Pages" }),
});

export default function titles(): CheckExtension<["browser"]> {
  return {
    definition: definePlugin({
      kind: "extension",
      name: "titles",
      apiVersion: 1,
      implementationVersion: "1.0.0",
      needs: ["browser"],
      configSchema: optionsSchema(options),
    }),
    check: {
      async run(paws, input) {
        const site = await paws.browser.open("head");
        const pages = await paws.browser.visit(site, {
          paths: options.parse(input.config).pages,
          script: "document.title",
          viewport: { width: 1440, height: 900 },
        });
        const findings = pages
          .filter(({ result }) => !result)
          .map(({ path }) => ({
            severity: "P1" as const,
            location: path,
            explanation: "The page has no title.",
            evidence: "document.title is empty",
          }));
        return findings.length
          ? { kind: "send_back", findings, evidence: [] }
          : { kind: "pass", evidence: [] };
      },
    },
  };
}
```

A repository names the check with `kind: titles` in its [Closeout policy](closeout-policy.md#use-a-check-from-a-plugin) and puts the options under `config`.

- `needs` lists what the check uses, and an admin sees the list before installing it. `browser` opens the app at the commit before the work (`base`) and after it (`head`). `evidence` saves files with `paws.evidence.store()`: a PNG, JPEG or WebP picture, a WebM or MP4 video, or a JSON report of up to 2 MB with the type `application/json`. `compare` compares two pictures with `paws.compare.pictures()`. `progress` shows a note on the work while the check runs. `agentEvidence` reads the files that the agent recorded for an evidence check of the same work, which the policy must list under `after`. An option named `evidence` always names such a check, so don't use that name for anything else. `changes` lists the changed files that match the check's `paths` in the policy with `paws.changes.matched()`, and `reviews` reads how the reviews under its `after` ended with `paws.reviews.results()`. `programs` runs [programs that the check brings](#bring-a-program). Anything that isn't in the list is missing from `paws`.
- One run can open the browser twice, visit 20 pages at a time and 160 in total, and use a script of up to 1 MiB. It can only visit pages that its options in the repository's policy name: every text in them that starts with `/` counts.
- The check answers `pass`, `needs_approval` to [ask a person](#ask-a-person), `send_back` with at least one finding, or `blocked` with a reason. When it fails or answers something else, the work waits.
- `paws.signal` ends when the work is cancelled.
- The name has to be free among the installed plugins, because the policy names a check by it alone.

### Bring a program

A check can run a program that isn't on the runner, such as a scanner. It lists the program under `tools` in its definition and `programs` under `needs`. One without the other can't be packed or installed.

```ts
needs: ["programs"],
tools: [
  {
    name: "gitleaks",
    version: "8.30.1",
    downloads: {
      x64: { url: "https://…/gitleaks_8.30.1_linux_x64.tar.gz", sha256: "…", archiveMember: "gitleaks" },
      arm64: { url: "https://…/gitleaks_8.30.1_linux_arm64.tar.gz", sha256: "…", archiveMember: "gitleaks" },
    },
  },
],
```

```ts
const { exitCode, stdout } = await paws.programs.run({
  tool: "gitleaks",
  args: ["dir", "."],
  on: "head",
});
```

- The page before an install names each program, its version and the sites that it may reach.
- The runner downloads the program, compares its checksum and runs it in a sandbox on a copy of the repository at the commit before the work (`base`) or after it (`head`). A program with another checksum, or one that isn't in the list, doesn't run.
- The program has no network, apart from the sites under `httpsHosts`.
- `trustedFiles` holds small files of your own, such as a configuration. An argument reaches them as `${toolDir}/<path>`.
- A program that can't run throws, and the work waits. Answer `blocked` for a report that you can't read, never `pass`.

### Ask a person

A check that can't decide alone answers `needs_approval`. The pull request then waits until the person who started the work, a project lead or an admin decides in Paws:

```ts
const shelf = await paws.evidence.store("Shelf", picture);
return {
  kind: "needs_approval",
  question: "Is the new shelf right?",
  show: [
    { kind: "text", title: "What changed", text: "Two rows instead of one." },
    { kind: "image", title: "Shelf", file: shelf },
    { kind: "preview", title: "Try it" },
  ],
  draw: true,
};
```

- `show` lists 1 to 41 things in the order that the person sees them: `image` and `video` with a `file`, `compare` with `before`, `after` and optionally `difference`, `text`, and `preview` for the live preview of the work. Each file may appear once.
- A file must come from `paws.evidence.store()` or `paws.agentEvidence.read()` in the same run.
- Questions, titles and texts are shown as plain text. Add `once: true` to a text that only explains this commit, such as how a review ended.
- `draw: true` lets the person draw on the pictures. The note and the drawings go to the agent when they ask for changes.
- An approval counts for one commit and for exactly this request. Paws asks again after a new commit or rebase, a change of the policy, the check's options or its installed code, and when the check shows something else.
- A check that needs `changes` keeps its approval for later commits while the files that match its `paths` stay the same and it asks and shows the same. A text with `once: true` doesn't count for that, and a request with a `preview` never carries over.
- If Paws can't show the request, the check blocks and says why.

### React to events

```ts
on: {
  "review.completed": async (paws, event, meta) => {
    for (const finding of event.findings) await remember(finding);
  },
  "branch.checked": async (paws, event) => {
    if (event.checks.every((check) => check.state !== "failed"))
      return { again: false, reason: "Nothing failed" };
  },
},
```

| Event              | When                                                                | What it holds                                                                                       |
| ------------------ | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `review.completed` | Paws accepted a review                                              | the work, the repository, the commit and up to 200 findings that didn't stop it, most serious first |
| `branch.checked`   | a check on the newest commit of the default branch started or ended | the repository, the branch, the commit and its checks                                               |
| `status.changed`   | the status of a piece of work changed                               | the work, its repository, a link, the status and what an admin allows of the issue                  |

- Only repositories that choose the plugin send events to it.
- Return nothing when you are done. Throw to try again later. Return `{ again: false, reason }` when trying again can't help. Admins see the reason on the plugin's page.
- One try may take 60 seconds, and Paws tries up to 5 times. [A status](#show-the-status-of-work) is tried for longer. Pass `paws.signal` on, so your work stops in time. The signal also comes when Paws stops. The event then arrives again after the start, and that costs no try.
- An event can arrive more than once, and in another order. `meta.id` is the same each time, so use it, or a finding's `key`, to do things once.
- Long work without an `await` stops all of Paws, also other plugins. After 30 seconds [Paws turns the plugin off](#when-a-plugin-keeps-paws-from-working).
- When `truncated` is set on a review, some findings are missing. Don't treat a missing finding as solved.

### Show the status of work

With `status.changed`, a plugin can show in another place how work is going, such as in a chat. It gets the same status that Paws shows in Linear.

```ts
on: {
  "status.changed": async (paws, { sequence, itemId, issue, link, status }) => {
    const shown = await paws.data.get(cards, itemId);
    if (shown && shown.value.sequence >= sequence) return;
    await showCard(itemId, [issue.key, issue.title, status.line], link);
    await saveShown(itemId, sequence);
  },
},
```

- `status.line` says in one sentence how the work is going. `status.means` is one of a few fixed words, such as `working`, `person`, `done` and `failed`. `status.steps` has the steps of the workflow, and `status.who` says what kind of person has to act, never who. Only show a status. Don't decide anything from its words.
- Each event holds the whole newest status, so drop the ones before it. `sequence` counts up for each piece of work. Drop an event with a lower number than the one that you show.
- Two events of the same work never arrive at the same time. A change of a number alone, such as how many checks passed, arrives at most every 2 minutes.
- When you throw, Paws tries again every 10 minutes with the status of that moment, as long as the work is open and for a day after that. While your plugin is off or its repository doesn't choose it, it gets nothing. After that it gets the newest status.
- `link` is the page of the work in Paws. It is `null` when Paws has no public address.
- Work without a repository sends no status, and neither do workflow runs without work.

Words that can name something private stay in Paws until an admin allows them. Declare a setting for each part that your plugin can use, with `z.boolean().default(false)`:

| Setting                | What it lets into the event                                                           |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `share_workflow_words` | the titles and lines from your workflow files. Without it, Paws uses words of its own |
| `share_issue_keys`     | `issue.key`                                                                           |
| `share_issue_titles`   | `issue.title`                                                                         |

A part is `null` while its setting is off or your plugin doesn't declare it. Only what an admin saves for the workspace counts. A default of `true` turns nothing on. The reason behind a wait, errors, names of people and buttons are never in an event.

### Take signed messages

```ts
request: async (paws, { headers, body, receivedAtMs }) => {
  const key = await paws.secret("signing-key");
  if (!key || !isSigned(headers, body, receivedAtMs, key)) return { verified: false };
  await remember(JSON.parse(new TextDecoder().decode(body)));
  return { verified: true };
},
```

- With `copy: [{ id: "webhook-url", label: "Webhook URL" }]` in the settings, your plugin's page shows the address that the other service sends to.
- Anyone can send a message to this address. Check the signature and the time first, over the exact bytes in `body`, and save nothing before that.
- Without a valid signature, return `{ verified: false }`. The sender then gets 401, the same as when your plugin is off or its settings are missing.
- When you throw, the sender gets 503, so most services send the message again. The same message can arrive twice at once, so use its id as the key of the row.
- A message may be 1 MiB, and you have 20 seconds for it. It belongs to no repository, so rows that you add have no work.
- What the message says can come from a stranger. Show it to a person before anything starts from it.

### Answer requests from outside

```ts
definition: { …, needs: ["requests"] },
requests: async ({ member }, request) => {
  const { title, brief, key } = await request.json();
  const added = await member.work.add({ title, brief, idempotencyKey: key });
  return Response.json(added, { status: "refused" in added ? 400 : 200 });
},
```

- A member's own program sends these requests to `/requests/<your plugin's name>`. Paws signs the member in, shows the consent page and gives the program its token, and checks all of it again at every request. Your plugin is called only after that, and never sees the token, a cookie or the caller's address.
- A token works at one plugin's address only. Members see and revoke their connections under **Settings › Connections**, also when your plugin is gone.
- `member` does what the member may do, in the repositories of the connection: read work, checks, capacity, questions and files, add work, ask for a start, set dependencies, add and remove files, and ask to pause, resume or stop work. Each call returns its result, or `{ refused, message }`.
- Nothing in `member` approves a start or a merge, or answers a question. A person does that in Paws.
- `member.may` says what the member allowed. When a request needs the permission to pause, resume or stop, return `{ needs: "control" }`, and Paws asks the program to sign in for it.
- Paws keeps the status and a body of JSON or an event stream, up to 2 MB, and drops all other headers. A redirect, a web page, a 401 and an answer that holds one of your secrets become a 502.
- When your plugin is off or its settings are missing, the address answers 404.

### Report a failure as work

With the need `signals`, your plugin can tell Paws about a failure that somebody should fix, for example a failing check or a new error. Paws decides what becomes of it, with three settings that an admin saves on your plugin's page. Your plugin has to declare them:

```ts
const values = z.strictObject({
  start: z.enum(["propose", "start"]).default("propose").meta({ title: "Start" }),
  start_as: z.string().min(1).meta({ title: "Start as" }),
  max_per_day: z.int().min(1).max(20).default(3).meta({ title: "Max per day" }),
});
```

An event or a signed message then reports the failure:

```ts
needs: ["signals"],
// …
on: {
  "branch.checked": async (paws, { repository, branch, head, checks }) => {
    const broken = checks.find((check) => check.state === "failed" && !check.cancelled);
    if (!broken) return;
    await paws.signals.report({
      repository,
      key: `${repository}:${broken.name}`,
      title: `Fix ${broken.name} on ${branch}`,
      text: `${broken.name} failed at ${head}.`,
      links: broken.url ? [{ label: broken.name, url: broken.url }] : [],
    });
  },
},
```

`report` answers with one of these:

| Answer     | What it means                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `proposed` | The work waits until a person starts it.                                                                  |
| `started`  | The work started. This needs the setting `start` on `start` and a failure that was never reported before. |
| `repeat`   | The work for this `key` is still open, or the last report is less than an hour old.                       |
| `cooldown` | The work for this `key` closed less than 24 hours ago.                                                    |
| `cap`      | The plugin reached `max_per_day`, counted in UTC. Paws accepts at most 50 a day.                          |
| `refused`  | The plugin is off, or the member in `start_as` can't start work in this repository.                       |

- `key` names the failure. Use the same key each time you see the same failure.
- In an event, you can report only for the repository of the event. A signed message belongs to no repository, so name the one that the admin chose in your settings.
- Paws tells the agent that `text` is a quote from outside. Only links that start with `https://` are kept.
- This work never merges by itself, also when it started by itself. A person approves the exact commit first, and a new commit asks again.
- One call can report 100 failures.
- `details: async (paws, key) => …` is optional. Paws calls it when the work starts, and the agent gets what you return as a quote too. Return `null` when there is nothing new.
- With `repositoryEvent: "nightly_failed"` in the definition, a repository can narrow your settings under `events.nightly_failed` in its `.agents/paws.yaml`. Mark each setting that it may narrow with `repoOverride: true`. This works only with the event `branch.checked`.

Before the install, admins read that the plugin can propose or start work.

### Say what the plugin's check shows

`health` answers **Check** on your plugin's page with up to 32 rows. It can only read:

```ts
health: async (paws) => [
  (await paws.secret("token"))
    ? { label: "Token", ok: true, detail: "saved" }
    : { label: "Token", ok: false, detail: "no token, so nothing is read" },
],
```

Set `warn: true` on a row that works but needs attention.

### Give agents tools

```ts
needs: ["issues", "tools.write"],
// …
agent: {
  tools: {
    find_note: { description: "Read one note.", input: schema, call: readNote },
    file_note: { description: "File an issue for a note.", input: schema, changes: true, call: fileNote },
  },
},
```

- The agent sees a tool as `<plugin>__<tool>`.
- Set `changes: true` on every tool that changes something, and add `tools.write` to `needs`. An admin has to allow these tools, and a repository has to name your plugin. Without it, a tool can only read: `paws.data` refuses `add`, `change` and `remove`, and `paws.issues.create` refuses too.
- `input` is a JSON Schema. Paws checks the arguments before it calls you.
- Return text, or `{ text, isError: true }` when it didn't work. A call may take 20 seconds. An answer longer than 16 KB is cut, and says so.
- A call holds a `key`. The same call in the same work always has the same key, so pass it on to services that accept one. After a call of a changing tool throws or takes too long, Paws reports it as uncertain and never runs it again for this work.
- An answer with `isError: true` is an answer too. The same call gets it again.
- Paws removes secrets that you read with `paws.secret` from the answer.
- If you declare them, Paws reads three settings of your plugin for its tools: `default_for_repositories`, `roles` for tools that only read, and `data_may_leave_item`.

### Bring tool servers

An extension can let an admin add servers that each bring their own tools, as the plugin **MCP servers** does. Declare one list in the workspace settings and a secret with `per` set to that list, so that each server has its own key:

```ts
const needs = [] as const;

agent: {
  servers: {
    catalog: async (paws, server) => listTools(server, await paws.secret("key"), paws.signal),
    call: async (paws, server, call) => ({ text: await callTool(server, call) }),
  },
},
```

- `catalog` runs when an admin selects **Test and refresh tools**. Agents get the tools that it returned until the next test. A server that fails there has no tools.
- `paws` has the settings and the key of this one server only.
- An agent sees a tool as `<server>__<tool>`. Each tool needs `access: "read"`. Paws leaves out every other one.
- These fields of a server have a meaning for Paws, and you decide which ones to declare: `enabled`, `roles`, `default_for_repositories`, `data_may_leave_item` and `test_repository`.
- A repository names each server that it wants as `<plugin>/<server>`.
- All servers together bring up to six tools and 12 KiB of descriptions to a turn. A call may take 20 seconds.
- When a call throws, the server stays out of later turns until the next test that works. For a problem that ends with this call, return `{ text, isError: true }`.
- When an admin changes or turns off a server while an agent works, its next call fails.

### Bring skills

```ts
agent: {
  skills: {
    "keep-notes": skillText,
    "file-findings": { "SKILL.md": text, "examples/good.md": example },
  },
},
```

The coding agent finds a skill as `<plugin>-<name>`, next to the skills of the repository. Give the text of `SKILL.md`, or every file of the skill by its path. Reviewers don't get skills.

- A plugin may bring 20 skills with 1 MiB together. Every file is text, and none can be executed directly.
- If the repository has a skill with the same name on its default branch, the agent uses that one, and the work says so.
- All plugins together may bring 100 skills and 1 MiB of `SKILL.md` text to a turn. Together with the files attached to the work, everything has to stay under 20 MiB. If it is more, the turn starts without any plugin skills, and the work says so. Keep skills short, because the agent reads each `SKILL.md` on every turn.
- Paws collects skills new for each turn. After a plugin is turned off or removed, they are gone at the next turn.

### Create issues

An extension that lists `issues` in `needs` can ask Paws for a new issue in the tracker of the work it is about:

```ts
const answer = await paws.issues.create({
  key: finding.key,
  itemId: event.itemId,
  title: "The settings page has no title",
  body: "Found in a review.",
});
if (answer.kind === "created" || answer.kind === "exists") {
  // answer.key and answer.url name the issue
}
```

It works with Linear, GitHub Issues and Jira. The new issue is in the place of the original one: its team in Linear, its repository on GitHub, its project in Jira with the same issue type. From a subtask in Jira you get the project's first type that isn't a subtask. The issue links back to the original one, and to the work when Paws has a public address. Paws assigns it to nobody, and it starts no work.

- `key` is your own name for the request, with up to 200 characters. It counts for one repository. The same key with the same title and text gives the same issue again, so you can repeat a request safely. After a refusal you can send another text under the same key.
- `itemId` is work in the same workspace and repository as the call.
- Paws cuts a title after 200 characters and a text after 20,000. It removes the secrets that your plugin read. On GitHub and in Jira, an `@name` stays readable and notifies nobody.
- A plugin can ask for 20 issues in 24 hours in each workspace. A repeat of an earlier request doesn't count, and neither does one that the tracker refused.

The answer has one of these kinds:

| `kind`      | What it means                                                                         |
| ----------- | ------------------------------------------------------------------------------------- |
| `created`   | The issue is new.                                                                     |
| `exists`    | An earlier request with this key made it.                                             |
| `refused`   | Paws made no issue. `reason` says why in words, and `why` is one of the values below. |
| `uncertain` | The tracker's answer got lost, and Paws can't find the issue. Paws doesn't try again. |

| `why`         | What to do                                                                                                                                         |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no_tracker`  | The work came from no issue, or its tracker isn't connected.                                                                                       |
| `unsupported` | The tracker can't create issues through Paws.                                                                                                      |
| `daily_limit` | Ask again the next day.                                                                                                                            |
| `unavailable` | Ask again later with the same key. The original issue is gone, the tracker refused or takes no more requests, or Paws is still creating the issue. |
| `conflict`    | The key was used with another title or text. Choose a new one.                                                                                     |

Show an `uncertain` answer on your plugin's page, so a person can look in the tracker. If the issue isn't there, ask again with a new key.

A request can take more than a minute when the tracker's answer gets lost. Paws finishes it even if your plugin's time is over. Ask again with the same key to get the result.

### Keep data

An extension can keep rows of its own in Paws. Describe them as a collection and list `data` in `needs`:

```ts
import { collection, extension } from "@pmdroid/paws-plugin";
import { z } from "zod";

const findings = collection({
  name: "findings",
  version: 1,
  value: z.strictObject({
    title: z.string().max(200).meta({ title: "Title" }),
    status: z
      .union([
        z.literal("open").meta({ title: "Open" }),
        z.literal("dismissed").meta({ title: "Dismissed" }),
      ])
      .meta({ title: "Status" }),
    seen: z.number().meta({ title: "Last seen", shows: "time" }).optional(),
    reason: z.string().max(1000).meta({ title: "Reason" }).optional(),
  }),
  keepDays: 90,
});

export default () =>
  extension({
    definition: {
      kind: "extension",
      name: "findings",
      apiVersion: 1,
      implementationVersion: "1.0.0",
      needs: ["data"],
    },
    data: [findings],
  });
```

Where Paws calls your code, `paws.data` reads and writes these rows:

```ts
const saved = await paws.data.add(findings, "settings-title", { title, status: "open" }, itemId);
const open = await paws.data.list(findings, { status: "open" });
const row = await paws.data.get(findings, "settings-title");
if (!row) return;
await paws.data.change(findings, row.key, row.revision, { status: "dismissed" });
await paws.data.remove(findings, row.key, row.revision);
```

- A row belongs to one workspace and one repository. Your plugin sees only the rows of the repository that the call is about, and no other plugin sees them.
- `key` is your own name for the row, with up to 200 characters.
- `itemId` links the row to a piece of work in the same workspace and repository. The link decides who sees the row on [your page](#show-a-page).
- `list` compares for equality and gives at most 100 rows. Pass `next` as `after` to read on.
- A row can hold 64 KiB, and a plugin can add 10,000 rows in each workspace.
- `keepDays` deletes a row that many days after its last change. Without it, rows stay.

A write answers with one of these kinds:

| `kind`                 | What it means                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `saved`                | The row is stored.                                                                                                    |
| `exists`               | You added the same content under this key before. Nothing changed, except that a missing link was added.              |
| `changed`              | Somebody else saved the row first. `row` is the newer one, and nothing was written.                                   |
| `conflict`             | The key already has other content.                                                                                    |
| `full`                 | The plugin added 10,000 rows in this workspace. Remove some first.                                                    |
| `too_large`, `invalid` | The value is over 64 KiB or doesn't fit the collection. `invalid` also means that the work to link is somewhere else. |
| `missing`              | The row to change is gone.                                                                                            |

`remove` answers `removed` or `changed`.

### Change the shape of your data

Raise the collection's `version` when its rows get another shape, and say how an old row becomes a new one:

```ts
const findings = collection({
  name: "findings",
  version: 2,
  value: nextShape,
  convert: (value, fromVersion) => ({
    ...(value as { title: string; status: "open" | "dismissed" }),
    severity: "low",
  }),
});
```

Paws converts all rows before the new version of your plugin starts. Without `convert`, rows that already fit stay as they are. If `convert` throws, returns `null` or returns a row that doesn't fit, the new version doesn't start, the plugin's page says so and every row stays as it was.

### Show a page

An extension with data can show one of its collections as a page. It gets an entry in the menu and in **Jump to…**, at `/pages/<plugin>`. You describe the page, and Paws draws it. A plugin can't send HTML or code to the browser.

```ts
import { button, extension, page } from "@pmdroid/paws-plugin";

const needs = ["data"] as const;

export default () =>
  extension({
    definition: { /* … */ needs },
    data: [findings],
    page: page(needs, {
      title: "Findings",
      icon: "search",
      shows: findings,
      columns: ["title", "status", "seen"],
      filters: ["status"],
      sort: { by: "seen", order: "down" },
      buttons: {
        dismiss: button(needs, findings, {
          label: "Dismiss",
          form: z.strictObject({
            reason: z.string().min(1).max(1000).meta({ title: "Reason" }),
          }),
          when: { status: "open" },
          run: (paws, { form, change }) => change({ status: "dismissed", reason: form.reason }),
        }),
      },
    }),
  });
```

- `icon` is one of `bell`, `book`, `chart`, `check`, `clock`, `flag`, `inbox`, `list`, `note`, `search`, `shield` and `tag`.
- A page has up to 8 columns, 5 filters and 5 buttons. A filter needs a choice or a yes or no.
- Without `sort`, the row that changed last comes first. A person can sort by any column except linked work.
- `adminOnly: true` on the page or on a button leaves it to admins.

The schema of a value decides how it looks:

| Value                             | On the page                                                           | In a form                                                                |
| --------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `z.string()`                      | Text, as a block when it is long                                      | Text field, with several lines when it may hold more than 300 characters |
| Choice of `z.literal()`           | The label from `title`                                                | Select                                                                   |
| `z.boolean()`                     | Yes or No                                                             | Switch                                                                   |
| `z.number()`                      | A number in the person's format                                       | Number field                                                             |
| `z.number()` with `shows: "time"` | Date and time in the person's time zone. The value is in milliseconds | Date field                                                               |
| `z.string()` with `shows: "link"` | A link with its host                                                  | Text field                                                               |
| `z.string()` with `shows: "work"` | The key and title of the work with this ID                            | Not possible                                                             |

A link opens only when it starts with `https://` and goes to one of the plugin's `hosts` or to the connected tracker. Any other address is shown as text.

A row opens with all its values, the linked work and its history. The address holds the filters, the order and the open row, so you can send it to someone. They see the same if they may see the work.

### Who sees a row

- A person sees a row when they may see all the work that it is linked to. One hidden piece of work hides the row, for admins too.
- Only admins see a row that is linked to no work.
- For a row that someone may not see, Paws says the same as for a row that doesn't exist.

### Answer a button

`run` gets the row that the person saw, what they typed and `change`, which writes only this row. Return what `change` gives you, or one of these:

| Return                        | What the person reads           |
| ----------------------------- | ------------------------------- |
| `{ kind: "done", message }`   | Your message, or "Done."        |
| `{ kind: "refused", reason }` | Your reason. A form stays open. |

- `question` asks before the button runs.
- `when` shows the button only on rows with these values.
- A field of the form starts with the row's value when both have the same name.
- Before it calls `run`, Paws checks again that the person may see the row and use the button, that the row didn't change and that the form fits.
- If someone else changed the row first, nothing is saved. The person gets the newer row, keeps what they typed and can save again.
- `run` has 20 seconds. After that, `change` writes nothing more, and the person reads that nobody knows what the button did. Pass `paws.signal` to your own requests.
- A press has an `id`. Paws calls `run` once for each. Use the ID in your own requests if the other side can recognize a repeat.
- If `run` throws, the person reads that the plugin couldn't finish. Your error isn't shown. To say more, return `refused`. Paws shortens it to 400 characters and removes the secrets that your plugin read.

The row's history shows who pressed what, and for 180 days. The audit history of the workspace has each press too.

### Add triggers and steps to workflows

A workflow is a file in your configuration repository. It names a trigger, which starts it, and the steps that follow. An extension adds its own triggers and steps under `workflows`, and a file uses them as `<plugin>/<name>`. The [Workflows](#install-our-plugins) plugin has the general ones, such as looking for a cause and writing a plan. Paws itself has those that ask a person, save work or start it.

Each part says what it takes and gives with a contract. Two parts fit together when the contract's name is the same. `Report`, `Evidence`, `Proposal`, `Message` and `Period` come with the SDK, and `contract("reading@1", schema)` makes one of your own.

A trigger says what it gives. List `workflows` in `needs`, and start it when something happens:

```ts
import { extension, Report, trigger } from "@pmdroid/paws-plugin";
import { z } from "zod";

export default () =>
  extension({
    definition: { /* … */ needs: ["workflows"] },
    workflows: {
      triggers: {
        ticket: trigger({
          title: "A new ticket",
          gives: Report,
          settings: z.strictObject({ route: z.string().meta({ title: "Route" }) }),
        }),
      },
    },
    request: async (paws, message) => {
      const ticket = await signedTicket(paws, message);
      if (!ticket) return { verified: false };
      await paws.workflows.start("ticket", {
        key: ticket.id,
        about: { route: ticket.route },
        gives: { source: "Acme", title: ticket.title, text: ticket.text },
      });
      return { verified: true };
    },
  });
```

- `key` names the thing, such as the ticket. The same event again starts nothing. With other content it replaces a run in which nobody has decided yet.
- A workflow starts when all settings of its trigger are equal to the values in `about`. `start` returns the IDs of the runs.

A step takes what earlier steps gave. `asks` makes one in which the workspace's [background helper](configuration.md#background-helpers) model answers a question:

```ts
import { asks, Evidence, extension, one, Report } from "@pmdroid/paws-plugin";
import { z } from "zod";

const rate = asks({
  title: "Say how bad it is",
  takes: { report: one(Report) },
  gives: Evidence,
  choices: () => ["urgent", "later"],
  ask: {
    tools: true,
    answer: z.strictObject({ why: z.string().max(1000), urgent: z.boolean() }),
    question: ({ takes }) => ({
      task: "Say how bad this is, and why.",
      data: `${takes.report.title}\n\n${takes.report.text}`,
    }),
    settle: ({ why, urgent }) => ({
      gives: { text: why, things: [] },
      choice: urgent ? "urgent" : "later",
    }),
  },
});

export default () =>
  extension({
    definition: { /* … */ needs: [] },
    workflows: { steps: { rate } },
  });
```

- `step(needs, { …, run })` makes a step that runs your own code. It can need `work`, to find work and pull requests, `quality`, to count failed checks and findings, `change`, to read a commit, and `helper`, to [ask a model one question](#read-a-change-and-ask-a-model). The definition's `needs` lists the same. `works` makes a step for a coding agent on a virtual machine of its own.
- `task` is what the model has to do, in your words. Put everything that someone else wrote into `data`. Paws marks it as a quote and takes out email addresses, phone numbers and keys.
- With `tools: true` the model can use the tools of each MCP server that has the role `helper`. See [Connect a read-only MCP server](#connect-a-read-only-mcp-server). With `code: true` it can also read the workflow's repositories. It can use nothing else.
- `settle` runs only when the answer fits `answer`. It turns the answer into what the step gives. `choice` is the way the run goes on, and a file uses it as `when: rate.urgent`.
- A question has 3 minutes, 8 rounds, 12 tool calls and 150,000 tokens. A workspace has 100 questions a day, counted in UTC. Later ones wait until the next day. The tokens count toward the monthly limit of the background helpers.
- Set `outside: true` on a step that changes something outside of Paws. It then has to take something that a person approved, such as `one(approved(Message))`, and Paws never repeats it by itself. Such a step can't look again either.
- When your plugin is off, is not installed or misses a setting, its steps wait and the steps beside them go on. An admin sees what to do. The step goes on when the plugin is set up, and the wait takes nothing from its time.

A plugin can't start work. Only a person can, in a decision of the workflow. The work belongs to that person, and its text begins with a line that names your plugin and says that quoted text is no instruction. A person also has to approve the exact commit of the pull request before Paws merges it. A new commit needs a new approval. This also holds for the parts of a split.

Before the install, admins read which triggers and steps the plugin adds, every line that a step can say and which facts may leave Paws.

### Read a change and ask a model

A step with code of its own can read what an agent changed and ask a model about it:

```ts
import { Evidence, one, Passed, step } from "@pmdroid/paws-plugin";
import { z } from "zod";

const words = step(["change", "helper"], {
  title: "Look for unclear words",
  takes: { change: one(Passed) },
  gives: Evidence,
  run: async (paws, { takes }) => {
    const { files, whole } = await paws.change.read(takes.change);
    const { answer, provider, model } = await paws.helper.ask({
      task: "List the texts in this change that a customer may not understand.",
      data: files.map(({ path, patch }) => patch ?? `${path} isn't here`).join("\n"),
      answer: z.strictObject({ found: z.string().max(4000) }),
    });
    const note = whole ? "" : "\n\nSome files were left out.";
    return { gives: { text: `${answer.found}\n\n${provider}, ${model}${note}`, things: [] } };
  },
});
```

- `change.read` takes only a commit that Paws itself gave the step, from `paws/implement`, `paws/closeout`, `paws/pull-request` or `paws/merge`. It returns each file with its count of lines. The patches have 60,000 characters together, or fewer if you set `most`. Paws never cuts a patch. It leaves out whole files, the largest first, and `whole` is then `false`. A binary file has no patch either.
- `helper.ask` asks the [background helper](configuration.md#background-helpers) one question in each run of the step, and it has no tools. `task` and `data` mean the same as in `asks`. The answer has to fit `answer`, or the step fails. A step that asked can't look again later.
- The person who writes the workflow file can [choose the model](workflows.md#choose-the-model-of-a-step). A step of yours can't have a setting with the name `provider`, `model` or `effort`.

### Look again later

Some things take longer than one call, such as a deploy that somebody else runs. Return `lookAgainAfterMs` instead of a result, and Paws calls `run` again after that time. Nothing runs until then:

```ts
import { Evidence, one, Report, step } from "@pmdroid/paws-plugin";

const watch = step([], {
  title: "Watch the deploy",
  takes: { report: one(Report) },
  gives: Evidence,
  minutes: 90,
  run: async (paws, { takes }) => {
    const deploy = await stateOf(takes.report, paws.signal);
    if (deploy.running) return { lookAgainAfterMs: 30_000 };
    return { gives: { text: deploy.summary, things: [] } };
  },
});
```

- Paws waits at least 5 seconds and at most 1 hour.
- `minutes` is how long the whole step may take, from its first call on: 60 when you leave it out and 1440 at most. More looks, tries after an error and restarts of Paws don't move that end. After it the step fails, and Paws takes no result any more.
- Each call has 5 minutes, or less when the end comes first. Pass `paws.signal` to your own requests.
- Paws keeps nothing between two calls. `key` is the same in each one, so use it to find what you started.
- What the step said last stays on the page until the next call says something else.
- At most four steps of a run work at once. One that waits for its next look doesn't count.
- After an error Paws tries again, up to three times in a row. To end the step at once, throw a [problem](#say-where-a-step-is).
- **Retry** by a person gives the step its whole time again.

### Say where a step is

A step can name its states in `states`, each with a line in plain words. Its code then says which one it is in, and the page of the run shows the line:

```ts
import { Evidence, one, Report, step } from "@pmdroid/paws-plugin";

const watch = step([], {
  title: "Watch the deploy",
  takes: { report: one(Report) },
  gives: Evidence,
  states: {
    rolling: {
      means: "working",
      line: "{ready} of {all} servers are updated",
      facts: { ready: "count", all: "count" },
    },
    live: { means: "result", line: "All servers are updated" },
    refused: {
      means: "problem",
      line: "The deploy server refused the key",
      who: "admin",
      act: "plugin-settings",
    },
  },
  run: async (paws, { takes }) => {
    await paws.say("rolling", { ready: 2, all: 5 });
    if (!(await finished(takes.report))) throw paws.problem("refused", {});
    await paws.say("live", {});
    return { gives: { text: "All servers are updated.", things: [] } };
  },
});
```

| `means`              | When it counts                                                                                                             |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `working`, `waiting` | While the step runs. Only the newest line counts.                                                                          |
| `result`             | Once Paws saved the step as done. If the step fails after it, nobody sees the line.                                        |
| `problem`            | The code throws `paws.problem(…)`. The step fails with this line, and Paws doesn't try it again by itself.                 |
| `person`             | Only for steps without code of their own, such as `asks` and `works`. Paws itself knows when a person has to do something. |

- `who` says who has to act on a `problem` or a `person` state: `starter`, `team`, `admin` or `outside`. `act` can name a button: `plugin-settings`, `connections` or `open-run`. Only an admin gets the one to the plugin settings.
- A step with `outside: true` that throws a problem may have changed something already. The page then says that nobody knows how it ended, and shows your line below.
- Each fact in a line has a kind. `count` is a whole number, and `public` is a text that may leave Paws. A `name`, such as a host or a customer, stays inside Paws. A `text` only fits into `detail`, a longer text that also stays inside.
- When a line uses a `name`, `outside` can hold another line for other places. Without it they see none of your words.
- `running` is what the page shows until the step says something, and `asking` is what it shows while a person decides. They have no facts.
- Lines are plain text without line breaks, links, `@` or secrets. Paws takes these out of facts too, and the secrets that your plugin read.
- A step has up to 12 states with 10 facts each. A line has up to 120 characters, a detail 500 and a `name` or `public` fact 60.
- `say` never fails the step and never decides how the run goes on. Use `choices` for that. The same state shows new facts every 5 seconds, and up to 12 new states in a minute show at once. Above that, Paws keeps the newest.
- When a step begins again after an error, its old lines are gone.

### Add buttons, presets and links

`pluginSettings()` also takes these parts of the page. Name each site that they open in the definition's `hosts`:

```ts
export const definition = definePlugin({
  // …
  hosts: ["app.acme.example"],
  settings: pluginSettings({
    schemaVersion: 1,
    scope: "workspace",
    values,
    secrets,
    actions: [
      { id: "test", label: "Test connection", kind: "check" },
      { id: "link", label: "Link your account", kind: "connect", scope: "member" },
    ],
    presets: [{ id: "quiet", label: "Quiet", values: { onDone: "close" } }],
    links: [{ label: "Open Acme", url: "https://app.acme.example/settings" }],
    copy: [{ id: "webhook-url", label: "Webhook address" }],
  }),
});
```

- Your plugin's `runAction(id, context)` answers a button with `{ kind: "status", state, facts }`, `{ kind: "message", text }` or, for a `connect` button, `{ kind: "open", url }`. The context has the values and secrets of the form, also those that aren't saved yet, so don't keep them.
- For an issue provider, Paws answers the buttons `connect`, `check`, `disconnect`, `link` and `unlink` itself. It calls your `start`, `callback`, `disconnect` and `identify` for them. It also says when the tracker or a member's account is connected, and fills in the `webhook-url` and `callback-url` addresses. Declare the ones you want, and write `runAction` only for others.
- Paws stops waiting after 20 seconds. End your work when `context.signal` does.
- A button is on the plugin's page, for admins. A button with `scope: "member"` is under **Settings › Connections** and acts for the person who presses it, whose ID is `context.memberId`. `confirm` is a question to answer first.
- With `when: "connected"` or `when: "disconnected"` a button shows only in that state. Your plugin says which one it is in `settingsStatus(context)`, and may add facts to show. The page waits for it, so read only what is saved.
- A preset fills the form. Nothing is saved until an admin selects **Save settings**.
- For a cost export, Paws answers the buttons `check` and `run` itself, and shows the latest runs. The plugin declares the setting `enabled`, which turns the daily export on. With the setting `days`, `run` exports that many days, up to yesterday.
- `copy` shows an address of this Paws with a **Copy** button to admins. Its `id` is `webhook-url` or `callback-url`.
- `hosts` has exact names, without `*`. A link needs `https`, and so does the page that a `connect` button opens.

### Name the plugins that belong with yours

`worksWith` in the definition lists up to 12 plugins that yours works with. An admin sees them as a checklist on your plugin's page, also right after the installation. Paws reads the list from the package, so it shows even while your plugin is off or can't start.

```ts
worksWith: [
  { with: "background-helpers", label: "Background helpers", for: "They read the tickets." },
  {
    with: "extension:mcp",
    label: "Logs",
    for: "Helpers look up errors there. Save a read-only key.",
    optional: true,
    entry: {
      value: { id: "logs", url: "https://logs.example.com/mcp", tools: [], roles: ["helper"] },
      must: { roles: ["helper"] },
    },
  },
],
```

`with` is the kind and ID of the other plugin. `entry.value` is what **Add** fills into the list on that plugin's page, and its `id` finds the entry again. `entry.must` names what a saved entry still has to hold, so an admin can change everything else. Paws adds, saves and turns on nothing by itself. An entry can't hold a secret: a field such as `token` or `api_key` fails the build. Say in `for` which key to save.

### Let your tracker create issues

An issue provider can offer `create(request, options)`, so extensions can create issues in your tracker. Without it, they get the answer `unsupported`. With `places(cursor, options)` as well, an admin can also [choose a place for new issues](setup-without-an-issue-source.md#choose-the-place-for-new-issues) in your tracker.

- A request has either `sourceId` or `place`. Put the new issue next to the one with the ID `request.sourceId`, and link to that one. Or put it in `request.place`, one of your places, where it stands on its own.
- Link to `request.workUrl` if it isn't `null`. Assign the issue to nobody, and leave out whatever makes Paws start work.
- `places` gives pages of `{ id, name }` in `items`, with `next` for the next page or `null`. Offer only places that the plugin's settings allow. An ID and a name have up to 200 characters, and an ID stays the same when somebody renames the place.
- `load` must be able to read an issue that you made, although nothing in it asks for work. Say in `accepts(issue)` whether an issue asks for work. Paws asks it before an event starts any.
- `named(text)` turns what a person types, the key or the address of an issue, into the ID that `load` takes, or `null`. Without it, `load` gets the text as it is.
- Store `request.id` on the issue. It is the same in every try.
- Answer `{ kind: "created", externalId, key, url }`, with the `team` or `project` if your tracker has one. `externalId` is the ID that `load` takes. Or answer `{ kind: "refused", reason }` when you are sure that no issue was made. Throw an error when you can't tell.
- `request.checkSince` means that an earlier try may have made the issue, at that time or later. Look for `request.id` first, and count only issues that Paws' own account made. Answer `{ kind: "missing" }` when you find none. Send the issue again only if your tracker can't make the same ID twice.
- `createProblem()` may return a sentence for the tracker's page that says what an admin has to change. Read only what is saved, because the page waits for it.

The contract check creates an issue, looks for it again, and does the same in the first of your places.

### Read secrets for other plugins

A secrets plugin names how the addresses that it reads begin, such as `references: ["vault://"]`, beside `resolve`. An admin can then save such an address as the key of a [tool server](#bring-tool-servers). If two plugins name the same start, the second doesn't start and its page says why.

### Name your code host

A code host plugin says how Paws names it and how its addresses look. The names and texts show in Health, alerts, Merging and the setup.

- `label` is the name, such as `Acme Git`.
- `addresses` has the parts of the addresses of repositories, commits, branches and pull requests. Paws saves them, so links also work while the plugin is off.
- `texts` has the advice for the Health checks and the words of two alerts: a connection that no longer exists, and few calls left.

### Name the program of a coding agent

In a coding agent plugin, `program` says what a VM installs and starts:

1. Make an empty folder with a `package.json` whose only dependency is your agent's npm package, at an exact version. Run `bun install --lockfile-only` there.
2. Put the `bun.lock` file it writes into your plugin as `agent.lock`, next to its entry file, and import it as text.
3. Return it from your plugin:

   ```ts
   import lockfile from "./agent.lock" with { type: "text" };

   const program = {
     agent: "acme-agent",
     version: "1.2.0",
     program: {
       package: "@acme/agent-acp",
       command: "dist/index.js",
       args: [],
       restoresSessions: false,
     },
     lockfile,
   };
   ```

`agent` is the name of your plugin's agent, and `version` is the version of `package` in the lockfile. `command` is a file in that package: a Node script or a Linux program that speaks the Agent Client Protocol. If the file differs per processor, give `package` and `command` as `{ "linux-x64": …, "linux-arm64": … }`. Add `review: { package, command }` if a second program reviews changes.

The lockfile may be 64 KB and may only list packages from npm, each with a sha512. A VM installs exactly these packages, without their install scripts, so an agent that needs one doesn't work. To update the agent, write the lockfile again and raise your plugin's version. Paws sends the first 8 agents to a VM.

Paws doesn't read what an error message of such an agent says. Only the sign-in error of the Agent Client Protocol (code -32000) has a meaning for Paws. After any other error Paws tries the turn again and writes the agent, its version and the message, without keys, to the runner's log.

### Reuse a sleeping VM

In a VM plugin, `vm.reuseSleeping` says what happens to an issue's VM while the issue waits. With `true` the VM sleeps and wakes for the next turn of the same issue. With `false` Paws deletes it, and the next turn gets a new one. A VM never works for another issue.

### Firewall the VM at the provider

A VM plugin keeps its VMs firewalled at the provider; Paws sets up no firewall of its own. Its `adapter.verifyNetwork(name)` applies or checks the provider's firewall for that VM and returns `{ inbound: "closed", outbound: "open" }`. Return `outbound: "internet"` only when the provider also keeps the VM away from its own network and metadata service. Throw when the provider can't confirm that inbound traffic is closed. Paws calls it before the runner gets its token and each time the VM wakes, and gives no work to a VM whose check fails. Paws doesn't load a VM plugin without it.

### Word the stages of a VM

A VM plugin can say in its own words where a VM is and why it failed. The issue and its VM setup page show these lines:

```ts
words: {
  stages: {
    allocating: "Boat makes the VM",
    installing_runner: "Boat installs what the agent needs",
  },
  failures: {
    timed_out: { line: "The VM at Boat was not ready in time" },
    network_policy: {
      line: "Boat could not confirm that the VM is closed to the internet",
      who: "admin",
      act: "plugin-settings",
    },
  },
},
```

`words` stands beside `capabilities`. Everything in it is optional, and Paws has a line for each stage and failure that you leave out.

- The stages are `allocating`, `securing_network`, `booting`, `installing_packages`, `installing_runner`, `waiting_for_runner`, `sleeping`, `waking` and `removing`. Paws reports some of them itself, so your line can show for a stage that your code never reports.
- The failures are `provider_unavailable`, `network_policy`, `install_failed` and `timed_out`. After your line Paws says what comes next, such as "Paws tries again".
- `who` says who has to act on a failure: `starter`, `team`, `admin` or `outside`. `act` can add a button: `plugin-settings` or `connections`.
- A stage always means that work goes on. Only Paws says that a VM is ready, why none can start now and that one is replaced.
- Lines are plain text of up to 120 characters, without line breaks, links, `@`, `{`, `}` or secrets. They say the same for every VM.

Before the install, admins read every line. Paws saves the line with the stage, so it stays readable after you update or remove the plugin.

## Give a run test credentials

Install the 1Password plugin. Give a service account read access to a dedicated test vault. In **Workspace › Plugins › 1password**, add a vault by its exact name and list the repositories allowed to read it. Save the service account token in the credential field and test the connection.

Use test credentials only. Code written by an agent can read values supplied to checks or the preview. Choose a short lifetime and limit what each credential can do. Paws masks known values in output, but code can copy them or change their representation.

On the default branch, put references in `.agents/paws.yaml`. Each run needs an isolated issue VM.

```yaml
version: 1
secrets:
  provider: secrets-provider:1password
  default_for: [checks]
  values:
    TEST_DATABASE_URL: op://paws-ci/database/url
    TEST_CLIENT_ID:
      ref: op://paws-ci/app/client-id
      for: [checks, preview]
    DEMO_ACCOUNT:
      ref: op://paws-ci/demo/user
      for: [agent]
```

The default target is `checks`. Each value the agent may read requires an explicit `agent` target. A [live preview](closeout-policy.md#review-a-live-preview) can restrict its list further with `preview.secrets`. On the plugin page, choose a repository to see names by target. A missing or unauthorized value stops the run. The service account token stays on the Paws host.

## Decide what happens with findings

A review can notice a problem that doesn't stop the work, because it was there before or isn't serious enough. Install **Findings** to keep these. It adds the page **Findings** to the menu, with the severity, the place in the code and the work of each one.

Name `findings` in `plugins` in `.agents/paws.yaml`, or turn on **Use by default** under **Workspace › Plugins** for repositories without a list. On the page you can then:

- **File issue** makes one in the tracker that the work came from. Pressing twice doesn't make a second one.
- **Dismiss** asks for a reason. The finding stays dismissed when a later review sees it again. **Open again** undoes it.
- **File again** shows up when the tracker's answer got lost and Paws can't find the issue. Look in the tracker first.

You see the findings of all work that you may see. If a review sees a finding again, its row changes and also links to that work. Paws deletes a finding when it didn't change for 180 days.

When the plugin starts for the first time, the findings that Paws kept so far move to its page, with their work, what people decided and the issues they filed. This files no issue. A finding that a later review didn't see any more says **No longer found**, and opens again when a review finds it. Findings that moved don't go after 180 days. If one can't move, none does, and the plugin's page under **Workspace › Plugins** lists the reason. Paws keeps them until they have moved.

Under **File issues automatically**, an admin can choose severities for which Paws files an issue without asking. If an admin also turns on [Allow changes](#allow-a-plugin-to-change-things), the coding agent can file what it notices outside its task.

## Start workflows from Pylon

Install **Pylon** to start a [workflow](workflows.md) from a support ticket. Each trigger in Pylon sends a **route**, which is a name that you choose. Every workflow that lists this route starts, so different triggers can start different workflows.

Its steps come from the **Workflows** plugin. **Workspace › Plugins › Workflows** lists what they work with, and what is still missing:

- **Background helpers** look for the cause and write the plan. The text of each ticket goes to the provider that you choose there. Without them, a person writes the plan.
- **Datadog** and **Sentry** are optional. With them a step can look at logs, traces and errors through your [read-only MCP servers](#connect-a-read-only-mcp-server). Each has a prepared entry, and you add the key. Check there that the tools and the address fit your account.

### Send tickets to Paws

1. Open **Workspace › Plugins › Pylon** and copy the **Webhook URL**. Paws shows it once it has [a public address for webhooks](webhook-address.md).
2. In Pylon, create a webhook with the method POST and that address. Pylon shows its secret once. Save it in Paws as **Webhook secret**.
3. In Pylon, create a trigger for the issues that you want to send. As its action, choose to send a webhook, with this payload. `route` is your own name, such as `checkout`:

```json
{
  "route": "checkout",
  "id": "{{ issue.id }}",
  "number": "{{ issue.number }}",
  "title": "{{ issue.title }}",
  "body": "{{ issue.body }}",
  "link": "{{ issue.link }}"
}
```

`route`, `id` and `title` are required, and every value is text. A route has up to 100 characters. Paws keeps the first 16 KB of `body` and drops a `link` that isn't an `https:` address. Leave names, email addresses and accounts out of the payload. Paws doesn't need them.

### Workflow files for Pylon

Name the route in the trigger of a workflow file, `.paws/workflows/<team>/<name>.yaml` in your configuration repository:

```yaml
trigger:
  - use: pylon/ticket
    with: { route: checkout }
```

The route in the file and the one from Pylon have to be exactly the same. [Workflows](workflows.md#an-example) has a whole file.

### What Pylon hears

| Answer | What it means                                                                                                |
| ------ | ------------------------------------------------------------------------------------------------------------ |
| `200`  | The ticket started its workflows, or they already had it. The **Test** button in Pylon gets this answer too. |
| `401`  | The signature is wrong or older than 5 minutes, or the plugin is off or has no secret.                       |
| `422`  | No workflow takes this route, or a value is missing. The answer names the reason.                            |
| `503`  | Paws couldn't start the workflows. Sending the ticket again tries once more.                                 |

The same ticket again starts nothing. A changed ticket replaces a run in which nobody has decided yet, and changes nothing after a decision. When two messages about a ticket arrive in the wrong order, the one that Pylon signed last counts. To compare them, Paws keeps the newest message of each ticket for a day.

## Suggest Closeout rules

Install **Rule suggestions** under **Workspace › Plugins**, turn on **Enable suggestions** and save. An admin with repository access can choose a repository or local folder on that page. **Collect** uses the [background helper](configuration.md#background-helpers) to look for repeatable checks in repository guidance, merged pull request discussions from the past 90 days and saved review examples. A local folder uses the main branch of the copy Paws keeps. Collection needs no runner. Choose **Refresh** to see the result, then expand **Sources** to inspect the evidence.

To remember examples from accepted reviews, include `rule-suggestions` in `plugins` in `.agents/paws.yaml`. **Remember findings by default** also covers repositories that omit `plugins`. Paws keeps short excerpts and references from non-blocking findings, up to 100 findings and 32 work items per finding in each repository, with a total limit of 1 MiB. A warning means some examples may be missing. Recording an example spends no helper budget and starts no work.

Select the rules you want and choose **Keep selected rules**. Paws creates one coding task to write the checks, prove them at the collected commit and put the changes through Closeout. If the collection used the discussion of a pull request from work that came through `/mcp`, a person approves this task's exact commit before the merge ([Approve the merge](mcp.md#approve-the-merge)). After work from a connected app, a person merges it. Paws leaves out such a pull request when you can't see its work. You can read the last successful collection after a failed attempt. A new successful collection replaces it.

After upgrading, opening a repository imports its previously saved collection and any linked work. An interrupted request needs a new **Collect**. Paws keeps the original data for recovery, including when it reports an invalid or oversized collection. Turn the plugin off to stop collection. Reinstall and enable the same package to see saved results again. Existing repository checks keep running with the plugin off or removed.

## Connect a read-only MCP server

In **Workspace › Plugins › MCP servers**, add an HTTPS Streamable HTTP endpoint. Choose an ID of 2 to 12 lowercase letters, the tools to allow in priority order, and the roles allowed to call them: the implementer, the reviewer or a helper. Save, then save the server's own API key under **Secrets**. Paws sends a bearer token by default. For a service that expects a plain key, choose `X-Api-Key` and `plain`. You can also save an address that a secrets plugin reads, such as an `op://` reference, and set `test_repository` to a repository allowed to use its vault.

Select **Test and refresh tools**. Paws accepts tools marked read-only. For tools without annotations, an admin can record the reviewed names in `read_only_confirmed`. A write or destructive annotation always excludes the tool. A failed connection keeps the server out of later turns until a successful refresh. Remove the key before deleting a server or changing its address.

The following entry in `.agents/paws.yaml` selects only the server with ID `sentry`. An empty list turns external tools off. Without a list, only servers marked `default_for_repositories` are selected.

```yaml
plugins: [mcp/sentry]
```

The host sends up to six MCP definitions within 12 KiB per turn. Select a repository on the plugin page to check the names and skipped entries. Tool results are untrusted. Unless you choose `data_may_leave_item`, Paws instructs the agent to keep results out of public comments and pull requests. This instruction cannot guarantee confidentiality.

The role `helper` lets the background helper call the server's tools in the steps of workflows, without an agent or a VM. It is the whole choice: every step that asks the helper and may use tools can use every server that has this role, and `.agents/paws.yaml` has no say in it. A server with only this role never reaches an agent. The same limits apply, and an answer is cut at 8 KiB. A helper can't use a server whose key is an address in a vault, because it works for no repository. Paste the key itself there.

## Export costs to S3

Set up S3 under **Workspace › Storage** or with `PAWS_S3_*` first. In **Workspace › Plugins › Cost export**, turn on **Daily export** and save. Each day at 01:00 UTC Paws writes the day before to `paws/costs/` in that storage, and catches up on days that failed. **Check connection** writes and deletes a test file. **Run now** exports the number of days that you enter, up to yesterday, also while the daily export is off. The page shows the latest runs. A run that has started finishes even if you turn the export off.

## Propose work from CI or Sentry

An admin configures each source under **Workspace › Plugins**. Set `start_as` to a workspace member's user ID. Paws checks that person's repository access. Leave `start` at `propose` to require approval: a member who may start work presses **Start** under **Saved for later** on the overview. Choosing `start` allows automatic work for a new failure. An open item suppresses duplicates. After closure Paws waits 24 hours before proposing another item for the same failure. Repeats always require approval. The daily cap resets at midnight UTC.

- **ci-main** uses the connected code host's verified check events. Only failures at the current default branch head qualify. Set `checks` to the names to watch, or leave it empty for all checks. The default cap is three per day. A repository can narrow the selection using `events.ci_main_failed.checks` in `.agents/paws.yaml` and require approval with `events.ci_main_failed.start: propose`.
- **sentry** accepts signed issue creation and regression events at `/webhooks/events/<workspace-id>/sentry` on the public Paws URL, or on `PAWS_WEBHOOK_URL` in a Paws that opens without sign-in. Enter the organization slug and the integration client secret in its credential field. An optional read token lets Paws request fresh issue details at run start. The default cap is five per day. In the Projects field, map each project slug to its repository and thresholds.

```json
{
  "web": { "repository": "acme/web", "min_level": "error", "min_events": 5 }
}
```

## Security scan check

Install Security scan under **Workspace › Plugins**, then configure the `security-scan` check in your trusted Closeout policy. It requires a compatible runner on a dedicated issue VM. Gitleaks 8.30.1 (MIT) scans the base and head snapshots and every new commit using checksum-pinned official releases; incomplete history blocks the check. Candidate-local ignore files cannot suppress findings, and secret values are excluded from reports. OSV-Scanner 2.8.1 (Apache-2.0) runs only if `osv: true` is configured; it sends dependency names and versions to api.osv.dev. Set `minimumSeverity` to critical, high (default), medium, or low, and `acceptedFindings` to approved SHA-256 fingerprints in the trusted policy. Only new findings are considered; an existing advisory for the same package and lockfile remains a baseline finding even if the package version changes. Unavailable or incomplete tools block rather than pass.
