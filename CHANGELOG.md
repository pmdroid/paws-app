# Changelog

Changes that need action on upgrade come first in each entry. Settings are in the [configuration reference](docs/configuration.md).

## 2027-01-02: Paws and the runner tell each other codes

### Changed

- **Release the runner first and update Paws right after it, with no work running.** Paws and the runner now send a code when a request is refused, a commit is rejected or a check tool fails, and nothing falls back to the older sentences. Until both are updated, a turn whose commits Paws rejects can hang or fail instead of going back to the agent.
- **Update the Claude Code, Codex and OpenCode plugins together with Paws.** The agent's plugin now says what kind of failure an error is: usage limit, signed out, provider, missing model, session too long, refusal or unknown. Paws no longer reads the agent's wording. A session that is too long and a refused request end the turn with that reason, and an unknown failure is tried again and written to the runner's log with the agent and its version.
- **An agent's plugin has no `limitPhrases` any more**, and Paws refuses a program that still has it. Paws tries the turn of such an agent again after any error but the protocol's own sign-in error ([Name the program of a coding agent](docs/plugins.md#name-the-program-of-a-coding-agent)).
- **Answers to questions that were open before the update can be asked for once more**, when Closeout asked because the branch was rewritten. Paws didn't save the cause of those questions.
- **The repositories page marks the file that is broken**, `closeout.yaml` too, and shows **Missing policy** only when the file isn't there.

## 2027-01-02: Each repository says where its VMs run

### Changed

- **Add `vm.providers` to `.agents/paws.yaml` in every repository, right after the update.** It lists where Paws may create issue VMs, in the order to try them, for example `providers: [host, boat]`. Without it the repository gets no new VM: its work waits, and the issue page shows the lines to add. VMs that already exist keep running. Update Paws first, because an older version refuses the whole file when it has the key ([Choose providers for a repository](docs/create-vm.md#choose-providers-for-a-repository)).

### Removed

- **The provider order and the Make new VMs here switches under Workspace › Virtual machines**, and **Allow new Hetzner issue VMs** on the Hetzner page. Paws ignores what was saved there. Keys, VM hosts, pauses after a provider error and the monthly limits work as before.

## 2026-12-30: Start works on proposals from Sentry and CI

### Fixed

- **Start on the overview now starts work that Sentry or a failed CI run proposed.** Paws refused it before with "This work waits for an approval before it starts." Work added through `/mcp` still needs its own approval ([Propose work from CI or Sentry](docs/plugins.md#propose-work-from-ci-or-sentry)).

## 2026-12-30: Work made from outside work keeps its merge approval

### Changed

- **Work that Paws makes from work an outside agent added through `/mcp` waits for a person's approval of its exact commit too.** That covers the pieces of a split, follow-ups, continuations, scheduled runs, finding groups and combined rule work, over any number of steps. It also covers existing work whose source Paws has recorded. A workspace admin or the member who started the item can approve it ([Approve the merge](docs/mcp.md#approve-the-merge)).
- **Follow-ups and continuations of work from a connected app are merged by a person**, like the work they come from.
- **Work from Rule suggestions keeps the merge approval of the pull requests it was collected from.** When a merged pull request came from work that an outside agent or a connected app added, the rules collected from its discussion wait for a person too. Choose **Collect** again for suggestions that were collected before this version.

## 2026-12-29: Cloud issue VMs reach Paws over Tailscale by default

### Changed

- **Allow port 8791 instead of 8787 in your Tailscale policy file, update the Tailscale plugin to 0.1.2, and restart Paws.** Finish or stop running work first. Paws now serves cloud VMs at this computer's own `.ts.net` name, without a certificate and without the dashboard ([Paws reachable only on Tailscale](docs/create-vm.md#paws-reachable-only-on-tailscale)). `PAWS_RUNNER_NETWORK_PORT` changes the port. A `PAWS_RUNNER_ENROLLMENT_URL` with a Tailscale address still wins and keeps its port.
- **Workspace › Virtual machines › Network starts on Automatic.** Paws uses an installed network plugin such as Tailscale once its key is saved, and Direct otherwise. The page shows which one runs now, which one runs after a restart, and why. MicroVMs on your own hosts and Hetzner VMs keep their address.
- **Paws creates no cloud VM that can't reach it.** It checks the network first. When that check or a new VM fails, it pauses the provider and says what to fix, and it goes on as soon as the network works. If your VMs reach a private address through a VPN of your own, list that network under **Private networks** ([The check before each VM](docs/create-vm.md#the-check-before-each-vm)).

## 2026-12-29: New issue VMs start work sooner

### Changed

- **A new issue VM gets its models as soon as its agent is installed.** Paws checks them then, reads each result when it arrives, and starts the waiting work. When another VM in the workspace already checked the same agent account and agent version, the new VM uses that list.
- **A sign-in check before the agent is installed no longer counts as a missing sign-in.** Paws also checks a refused sign-in on an issue VM once more after a minute.

## 2026-12-29: Paws notices credit added to a workspace key

### Changed

- **Waiting work goes on by itself after you add credit to a used-up workspace key.** You no longer save the key again. Every 10 minutes Paws asks one of the provider's paid models for a one-word answer with that key. The provider bills only the answer that shows that there is credit again, usually far below one US cent ([Sign in to agent accounts](docs/runner-enrollment.md#sign-in-to-agent-accounts)).

## 2026-12-29: Runners can reach Paws over plain HTTP

### Added

- **`PAWS_RUNNER_ENROLLMENT_URL` can be an `http://` origin**, for local and on-premises networks without certificates. Paws then serves the runners' address without `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH`, and runners, VM hosts and issue VMs work through it. Their tokens, the agents' sign-ins and each run's work cross that network unencrypted, and **Workspace › Health** says so ([Plain HTTP](docs/runner-enrollment.md#plain-http)). Runners need the runner release that comes with this version. The dashboard still needs HTTPS off this computer.
- **The Add a machine command removes a `serverCa` that Paws no longer gives** from an existing `/etc/paws-runner/config.json`.

## 2026-12-28: Cloud VM plugins own their firewalls

### Changed

- **Update the Boat plugin to 0.2.0, the Hetzner plugin to 0.3.0 and the exe.dev plugin to 0.2.0.** Earlier versions no longer load. Each cloud VM plugin now applies or checks its provider's firewall for every VM, and Paws gives no work to a VM whose check fails. A VM plugin of your own needs `verifyNetwork` ([firewall the VM at the provider](docs/plugins.md#firewall-the-vm-at-the-provider)), or it no longer loads.

## 2026-12-28: One runner token, agents from their plugins, and one VM per issue

This version of Paws and the runner package released with it work only with each other. Finish or stop running work before you update, then update Paws and every runner.

### Changed

- **Paws no longer converts settings that an older version saved.** Coming from a version before December 27, 2026, save the plugin settings under **Workspace › Plugins** and the workspace settings again. That includes a Tailscale key that is still only a file in `~/.paws/secrets`. A plugin built for an older Paws must be built again. Paws names a saved setting that it doesn't know at startup and doesn't delete it. A `config.toml` in the Paws home no longer stops the start: set `PAWS_DATABASE_URL` if you use your own Postgres server.
- **Paws no longer reads files that an older version left in `~/.paws/secrets`.** If your installation still keeps its secrets there and never started with the secrets in the database, save them in Paws again. Paws no longer moves or deletes the `.retired-…` folders there either. They still hold usable secrets, so delete them when you no longer need them. `paws storage backfill` and the screenshots that an older version sent to Linear are gone from the dashboard; the rows stay in the database.
- **Every runner must join again.** Runners now connect to the address of the dashboard, or to `PAWS_RUNNER_ENROLLMENT_URL`, with one token instead of a certificate and signed commands. Runners from before show as offline. Run a new command from **Runners** on each host, then revoke the old entry. Paws deletes an awake issue VM from before at once, and one that sleeps when it wakes. Their issues go on with new VMs.
- **Port 8788 is gone.** Paws ignores `PAWS_RUNNER_HOST`, `PAWS_RUNNER_PORT`, `PAWS_RUNNER_URL`, `PAWS_RUNNER_TLS_KEY_PATH` and `PAWS_RUNNER_TLS_CERT_PATH`. Remove them and close the port. With a private enrollment address, set `PAWS_TLS_KEY_PATH` and `PAWS_TLS_CERT_PATH` to its certificate, or Paws doesn't start.
- **`PAWS_HETZNER_ISSUE_VM` is gone.** Paws ignores it. Set up Hetzner on the Hetzner Cloud page under **Workspace › Plugins**, then restart Paws. Paws still deletes a server that the variable made, and makes new ones once that server is gone.
- **Save the Hetzner settings again if you use Hetzner servers.** Do it on the Hetzner Cloud page under **Workspace › Plugins** after the update, then restart Paws. Until then new servers install the old runner, which can't connect.
- **The agent plugins decide which agent versions run.** The runner package no longer holds Claude, Codex and OpenCode. Update the three agent plugins to 1.2.0. Each VM installs the programs they name from npm, so a VM without a snapshot must reach `https://registry.npmjs.org`.
- **The runner and the agents run as one user, `paws-runner`.** The `agentUser` setting is gone. An agent can read the runner's token and the sign-ins on its VM, and the VM keeps it away from everything else ([what an agent can read](docs/runner-enrollment.md#what-an-agent-can-read-on-its-vm)). A host that lets agents use Docker starts with an empty image store; the old images stay in `/var/lib/paws-agent-docker`. If `agentUser` was `"runner"`, allow Docker again.
- **Old dashboard addresses are gone.** Links that an older version made under `/runs`, `/sessions`, `/verdicts`, `/epics` and `/queue` open the overview instead of the issue, and `/api/aliases` is gone. A run's transcript and a question keep their links.
- **An issue VM works for one issue only.** It sleeps while its issue waits and is deleted when the issue is finished. New work always starts on a new VM.
- **Agents read GitHub through Paws.** No GitHub token goes to a runner. Update the GitHub plugin to 0.2.0, or `gh` doesn't work in a turn. Update the Hetzner plugin to 0.2.0 and the Boat plugin to 0.1.1.
- **Only Paws renews agent sign-ins.** An older Claude account that was signed in through the browser asks you to sign in again when its access ends. Paste the token that `claude setup-token` prints under **Settings › Agent accounts**. Nothing saved is deleted.
- **Finish or cancel questions, plans and files, and their schedules, before you update.** Paws only makes code changes now and no longer tells such saved work apart, so it would run as a code change. Finish or stop running work too: the new runner stops work that it can't read instead of going on with it. A pull request text that Paws held back because of the old Connections tool is no longer held back, and an open question about a plan can no longer be answered.

## 2026-12-28: Prices come from providers, models.dev and VM plugins

### Changed

- **Runner prices and model prices are no longer settings.** Paws drops the saved monthly price of each runner and the token prices typed under **Costs › Settings**, and `/api/settings/runner-prices` and `/api/settings/model-prices` are gone. Runners have no cost from now on; ledger days already written keep their runner rows. An agent's cost is what its provider reports with the turn, such as OpenRouter or Claude Code. A turn that reports none is estimated from the token prices that [models.dev](https://models.dev) lists for that exact model, read every 6 hours. A model that models.dev doesn't list shows an unknown cost.
- **Hetzner reads its prices from Hetzner.** The server and public IPv4 price fields are gone from its page. Paws reads both from Hetzner's price list each time you save, and converts a project that bills in euros to US dollars at the European Central Bank's rate of that day. Save the Hetzner settings once after updating so the prices typed earlier are replaced.

## 2026-12-27: GitHub no longer ships with Paws

### Changed

- **Install the GitHub plugin so Paws can change code, open pull requests and merge them.** Finish or stop running work before you update. Then install `@pmdroid/paws-plugin-github` [as a plugin](docs/plugins.md#install-our-plugins) and restart Paws. The App, the connection and the chosen repositories stay stored, so nothing has to be connected again. People keep signing in with GitHub without the plugin, and work without a repository still runs. The GitHub Issues plugin runs only while the GitHub plugin does.

## 2026-12-27: Installed plugins always run

### Changed

- **The Plugin system switch under Workspace › Experimental is gone.** Every plugin that you installed runs from the next start, and its settings are always on its page under **Workspace › Plugins**. Paws ignores the saved switch. If you had it off, check two things first. Work now waits if a `plugins:` entry in a repository's `.agents/paws.yaml` names a plugin that isn't installed or sets something the plugin doesn't let a repository set, so remove such entries. And Paws can create VMs at an installed cloud VM provider from someone else once its key is saved. To start Paws without its plugins, set `PAWS_PLUGINS=off`.
- **Doctor no longer checks for the Claude and Codex programs.** Agents run on runner VMs, so the computer that runs Paws doesn't need them.

## 2026-12-27: exe.dev, Boat and Hetzner no longer ship with Paws

### Changed

- **Install the Hetzner plugin to use Hetzner servers.** The same steps as for exe.dev below apply, with `@pmdroid/paws-plugin-hetzner`. The cost record of a server that still exists stays open and counts toward the month.
- **Install the Boat plugin to use Boat VMs.** The same steps as for exe.dev below apply, with `@pmdroid/paws-plugin-boat`. Paws makes no new Boat snapshot until then either.
- **Install the exe.dev plugin to use exe.dev VMs.** If you use them, finish or stop running work before you update, then install `@pmdroid/paws-plugin-exe-dev` [from a file](docs/plugins.md#build-our-plugins-as-files) and restart Paws. The saved token must also be allowed to run [`share show`](docs/create-vm.md#give-paws-an-exedev-token). Until then Doctor and the log name each exe.dev VM that still exists. Paws doesn't make, wake or delete any, and keeps its record of them. A VM that is on keeps costing money.

## 2026-12-27: Plugin pages no longer show repository values

### Changed

- **`GET /api/settings/plugins` no longer answers `effective`, `sources` and `mainCommit`, and ignores `?repository=`.** A script that read them uses `workspace` and `defaults` instead. `repositories` is there only for an admin, beside `githubIssues`. A plugin's page under **Workspace › Plugins** shows the plugin defaults and the workspace values, and each setting that a repository can set for itself says so. What `.agents/paws.yaml` sets still applies to work in that repository; read it in that file.

## 2026-11-26: Paws no longer reads config.toml

### Changed

- **Set `PAWS_DATABASE_URL` in the service environment if `config.toml` named your database.** Paws no longer reads `~/.paws/config.toml`. When the file exists and `PAWS_DATABASE_URL` is not set, Paws refuses to start with `Set PAWS_DATABASE_URL in the service environment; config.toml is no longer read`. With the variable set, the file is ignored and left in place. Settings live in the database. See [Database](docs/postgres.md).

## 2026-11-17: One baseline migration; older databases are refused

### Changed

- **Reset the database before starting this version.** The Postgres migrations are squashed into one `0000_baseline`. Paws refuses a database created by an older Paws, prints `This database was created by an older Paws. Reset it to start this version.` and exits with status 1 without changing it. Move `~/.paws/pglite` aside or drop and create the database at `[database] url`, then onboard again. `paws doctor` reports the same message. See [A database from an older Paws](docs/postgres.md#a-database-from-an-older-paws).

## 2026-11-15: Runners install through apt

### Changed

Existing runners need one manual install on each host after active work finishes:

```sh
curl -fsSL https://get.paws.boo | sudo sh
```

The installer configures the signed Paws apt repository and installs the runner through apt. Separate release manifest signatures are removed. Paws does not upgrade runners through the control plane. Use the same command for later upgrades. See [runner enrollment](docs/runner-enrollment.md).

## 2026-11-11: Paws runs on Postgres and starts fresh

### Changed

- **The upgrade moves Paws to Postgres and starts on an empty database.** Paws runs embedded Postgres (PGlite) in `~/.paws/pglite`, or the Postgres server named by `[database] url` or `PAWS_DATABASE_URL`. At the first start, `~/.paws/paws.db` is renamed to `paws.db.pre-postgres-<UTC time>` beside it, with its `-wal` and `-shm` files, never deleted, and one journal line names it. Nothing is copied over: pair each runner again after moving its identity aside, and connect GitHub and Linear again in **Settings**. Delegate in-progress issues again. Secrets, `config.toml` and the environment file stay. See [Moving to Postgres](docs/database-reset.md).
- `paws login slack` needs `[database] url`.

## 2026-11-09: Paws no longer resets a pre-drizzle database without asking

### Changed

- **Paws refuses to start on a `paws.db` built by the earlier migrations.** The error names the database and lists what a reset loses, and the refused start changes nothing on disk. To set the database aside and start on an empty one as before, set `PAWS_RESET_LEGACY_DATABASE=1`. See [Database reset](docs/database-reset.md).

## 2026-11-09: Paws and runners run on Bun 1.4.4

### Changed

- **A host that runs Paws needs Bun 1.4.4 on `PATH`** (`mise use -g bun@1.4.4`); `paws install` refuses any other version. Runner packages bring their own Bun, so upgrading a runner needs nothing extra. A runner release is verified by the installer in its own package, so upgrades work across this change; a release built for 1.4.2 is older and is refused as a downgrade, as before.

### Fixed

- A synchronous child process no longer loses its exit after a garbage collection, which left the process spinning beside a zombie child. This was a Bun 1.4.2 bug; Paws makes synchronous git calls on the control plane and in tests.

## 2026-11-07: Settings saves go to the database, and GitHub deliveries keep their payload

### Changed

- **The Settings page no longer writes `config.toml`.** A save goes to the database's `setting` table, so every Paws process sharing the database reads it on its next use. `config.toml` is the starting point while the table is empty. After the first save, edit agents, merging, queue, time limits, checkout and brief settings on the Settings page; Paws ignores those sections of `config.toml` from then on. See the [configuration reference](docs/configuration.md).
- A GitHub delivery's payload is kept with its delivery id and deleted with it after three days.

## 2026-11-07: drizzle-kit owns migrations, and the upgrade resets the database

### Changed

- **The upgrade resets the database.** At the first start, a `paws.db` built by the earlier migrations is renamed to `paws.db.pre-drizzle-<UTC time>` beside it, with its `-wal` and `-shm` files, never deleted, and Paws starts on a new database. One journal line names the renamed file. Nothing is copied over: sign in to the dashboard as a Linear workspace admin to make the workspace again, connect the GitHub App again in **Integrations**, and pair each runner again after moving its identity aside. Delegate in-progress issues again. Secrets, `config.toml` and the environment file stay. See [Database reset](docs/database-reset.md).
- drizzle-kit migrations create and change the schema, starting from `0000_baseline`, the exact SQL of the schema the earlier migrations built. A new migration is generated from the Drizzle schema with `drizzle-kit generate`.

## 2026-11-05: Runner-backed runs get the repository's runtimes again

### Fixed

- A runner-backed run reads `mise.toml`, `.mise.toml` and `.tool-versions` from the `origin/main` its bare mirror last fetched. Since runner-backed items stopped keeping a worktree, every item read `origin/main` through the mirror's shared `FETCH_HEAD`, and items read at the same time could see each other's half-written fetch and dispatch with no runtimes, so Closeout could not find Bun.
- When Paws cannot read the runtime files, it retries the read twice, then posts one line naming the cause in Linear and journals one line for the run. The runner journals the runtimes each run asked for. See [runtimes](docs/runtimes.md).

## 2026-11-04: The Closeout stop hook runs with Bun

### Changed

- The Closeout stop hook is a TypeScript file run by the Bun that runs Paws or the runner (`/opt/paws-runner/bin/bun` on a runner, with runner 0.1.67), so a host no longer needs `python3` for it. Workspace hooks still need `python3`.

## 2026-11-04: No control-plane worktrees for runner-backed items

### Changed

- With runner execution, Paws keeps only the bare mirror of each repository. A runner's candidate is imported under `refs/paws/candidates/<item>` in the mirror, with the same checks as before, and Closeout, the merge lane and publication read that ref. `~/.paws/worktrees/` stays empty for runner-backed items, and the worktree sweep removes the ones an earlier release left once no work for the item runs in this process.

## 2026-11-04: The merge lane rebases on a runner

### Changed

- **Upgrade runners to 0.1.63** to move merge-lane rebases off the Paws host. With an older runner, or none online, the lane rebases on the Paws host as before.
- When `main` moved, the merge lane asks a runner to rebase the branch and push it, then checks the pushed head before it uses it: it must descend from `main` and carry the same patch (`git patch-id --stable`). A refused head, a failure or no answer within 10 minutes falls back to the rebase on the Paws host once, with a journal line. A conflict on the runner goes back to the agent as before.

## 2026-11-03: The status snapshot API is removed

### Removed

- **`GET /api/status` is gone.** So are its `slices` query, `GET /api/status/items/<id>` and the item's check log route; each answers 404. A script that read them reads the page resource it needs instead: `/api/overview`, `/api/issues`, `/api/issues/<id>` (and its `/attempts/<n>/checks/<check id>/log`), `/api/questions`, `/api/merge-queue` or `/api/evidence`. Old `/status` page links still redirect to `/dashboard`.

### Changed

- The per-minute response-size journal line is now `dashboard payload minute=… largest_bytes=… path=… responses=…`. Search for `dashboard payload` instead of `status payload`.

## 2026-11-01: The command reviewer gets the issue brief and earlier findings

### Changed

- **Upgrade runners to 0.1.55** for this. An older runner still runs the review, without the instructions.
- Closeout's review command now gets review instructions: the issue brief, a rule that behaviour the issue asks for is not a defect and that a declined finding is not raised again unless the new code changes it, and the earlier rounds' findings. They stay under 8 KiB, and the latest round's findings are kept first. Claude gets them with `--append-system-prompt`. Codex gets them as the `codex exec review` prompt, which names the base and head in place of `--base`.

## 2026-10-27: Closeout's live review runs the agent's review command on the runner

### Changed

- **Upgrade runners to 0.1.47.** The independent review now needs it. On an older runner the review is blocked with "needs runner 0.1.47 or later".
- The live Closeout review runs the reviewer profile's own review command on the item's runner, in the run's checkout at the candidate commit, with the runner's login. Codex runs `codex exec review --base <base>` and Claude runs `/code-review <base>..<head>`. Paws no longer sends a rendered prompt: the review skill, the diff, the brief and the finding format stay out of it. The policy digest is unchanged.
- The reviewer profile needs a Claude or Codex model. `scope: diff` on a review item no longer narrows the review.

## 2026-10-27: "When main moved before the merge" has its three choices again

### Changed

- **`[merge] main_moved` accepts `"ci"`, `"overlap"` and `"closeout"` again, and a missing key means `"ci"`.** `config.toml` with `"ci"` or `"overlap"` starts Paws again, and Settings › Merging saves all three choices. Items that already started keep the value they resolved when they started.
  - `"ci"`: after a rebase, the new head merges once its CI is green. Closeout does not run again; the new head carries the acceptance of the head the lane rebased.
  - `"overlap"`: when main's new commits touch none of the pull request's files or package roots, the pull request merges without a rebase. When they do, or GitHub requires branches to be up to date, the branch is updated and waits for CI.
  - `"closeout"`: every rebased head goes back through Closeout, as on 2026-10-26.
- The merge lane still squashes only when `mergeable(S)` holds, with GitHub's expected-head guard set to S. A changed Closeout policy sends a carried head back through Closeout.

## 2026-10-26: One way back to the agent, one way to ask, one merge predicate

### Breaking

- **`[merge] main_moved = "ci"` is rejected.** Paws no longer starts with it, in `[merge]`, `[merge.projects.*]` or `[[merge.rules]]`. The setting merged a rebased head that Closeout never saw. Set the key to `"closeout"` or remove it; every rebased head now goes through Closeout before it can merge. `"overlap"` is rejected the same way. Reverted on 2026-10-27.
- **`exhausted` and `awaiting_signoff` are no longer work-item states.** A migration moves `exhausted` rows to `failed`; nothing wrote `awaiting_signoff`. `GET /api/status` no longer returns either state. A spent budget is now an open question in `awaiting_input`.
- **`[merge] ci_fix_attempts` no longer sets a CI budget.** Red CI is a fix round and counts against the Closeout policy's `retry.fix_rounds_per_item`.
- **The rebase budget no longer refills when main advances.** Three returns in a row on a known main, six in any rolling hour; only a person's reply in the item's session refills it.

### Added

- `retry.attempts_per_check` and `retry.fix_rounds_per_item` in the Closeout policy, both defaulting to 3. `maxFailedAttemptsPerItem` stays as an alias for `attempts_per_check`.
- The merge lane squashes only when `mergeable(S)` holds, with GitHub's expected-head guard set to S. A rebase in the lane produces a new head that goes back to `verifying`.
- A changes-requested review on the pull request restarts the item once per review id with the review and its threads. The agent fixes what it is confident about and asks in the session about the rest. A comment-only review posts its threads once.
- Human visual review is a pending-human check inside `verifying`, bound to the head, and carried over a rebase that leaves the patch unchanged.
- After the pull request response, a Linear session stays quiet: rebase, re-verification, CI and queue position move only the title and plan, and one final response says merged or closed. Blocked and queued items name what they wait for, and the keepalive names the current step every 25 minutes.
- A stop ends in one response naming the branch, its commits and the pull request state.
